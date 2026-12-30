/**
 * Tool routing with the real MiniLM, on the requests people actually sent. The fake embedding in
 * tool-embedding-ranking.test.ts proves the ranking code; only the real model shows what a message
 * routes to. Runs where the model and OGAI-E's engines are on disk: point OFFGRID_ROUTING_MODEL_DIR at a folder
 * holding Xenova/all-MiniLM-L6-v2 (the app's models folder, or its .cache parent), and OFFGRID_ENGINE_FOLDER at the
 * engines.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import path from 'node:path'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: {},
  shell: {},
  ipcMain: { handle() {}, on() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { enabledToolSchemas } from '../../tools'
import { contextualToolRoutingText, selectRelevantToolsSemantic } from '../tool-embedding-ranking'
import { embedOnOgai } from '../../search/search-engine'
import { stopOgai } from '../../ogai'
import { resolveTransformersPackage } from '../../model-paths'
import { selectChatToolSchemas } from '../chat-tool-selection'

const MODEL = 'Xenova/all-MiniLM-L6-v2'
const root = process.env.OFFGRID_ROUTING_MODEL_DIR
const folder = root && resolveTransformersPackage(MODEL, 'model.onnx', [path.resolve(root)])
const onDisk = !!folder && !!process.env.OFFGRID_ENGINE_FOLDER

const embed = async (text: string): Promise<number[]> =>
  (await embedOnOgai(path.join(folder!, 'onnx', 'model.onnx'), [text])).result[0]!

afterAll(() => stopOgai())

async function routedTo(request: string): Promise<string[]> {
  const tools = (await enabledToolSchemas([])).map((tool) => tool.schema)
  const picked = await selectRelevantToolsSemantic(
    contextualToolRoutingText(request, []),
    tools,
    { embed },
    request
  )
  return picked.map((tool) => (tool as { function: { name: string } }).function.name)
}

describe.skipIf(!onDisk)('tool routing with the real model', () => {
  it('offers no web tool to a request that rules the web out', async () => {
    expect(
      await routedTo(
        'Extract the handwritten Spanish text from the attached image. Do not attempt to access the web.'
      )
    ).toEqual([])
    expect(
      await routedTo('Translate this photo of a menu into English. No internet please.')
    ).toEqual([])
  }, 60_000)

  it('offers read_url to a request to read a web address', async () => {
    expect(await routedTo('Read https://en.wikipedia.org/wiki/Rome and summarise it')).toContain(
      'read_url'
    )
    expect(await routedTo('what does this page say? https://stripe.com/pricing')).toContain(
      'read_url'
    )
    expect(await routedTo('Fetch the text of https://example.org')).toContain('read_url')
  }, 60_000)

  it('offers read_url to a chat message that links a page without asking to read it', async () => {
    const tools = (await enabledToolSchemas([])).map((tool) => tool.schema)
    // Sent to a remote model on 14 Dec 2026; the model got no tools and guessed the repository.
    const { tools: offered } = await selectChatToolSchemas(
      'Hello, how are you doing? Can you explain what is being done in this repository: http://github.com/off-grid-ai/qwen4-phone',
      tools,
      [],
      { contextSize: 4_096, conversationId: 'real-model-link', embed, semanticWaitMs: 30_000 }
    )
    expect(offered.map((tool) => (tool as { function: { name: string } }).function.name)).toContain(
      'read_url'
    )
  }, 60_000)
})
