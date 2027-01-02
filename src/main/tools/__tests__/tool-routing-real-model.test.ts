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

import { WORKSPACE_TOOL_SCHEMAS } from '@offgrid/workspace'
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

/** Joins the chat's tools once a picture model is on the computer; its example requests route it. */
const PICTURE_TOOL = {
  type: 'function',
  function: { name: 'generate_image', description: 'Create a picture from a description.' }
}

/** The running app registers these two; their example requests route them. */
const ACTING_TOOLS = [
  { type: 'function', function: { name: 'web_use', description: 'Do a task on a website.' } },
  { type: 'function', function: { name: 'computer_use', description: 'Do a task in an app.' } }
]

async function routedTo(request: string): Promise<string[]> {
  const tools = [
    ...(await enabledToolSchemas([])).map((tool) => tool.schema),
    PICTURE_TOOL,
    ...ACTING_TOOLS
  ]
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

  it.each([
    'Write a story of 900 words about a garden.',
    'Write a bedtime story for my daughter about a cat',
    'Write three sentences about the history of coffee.',
    'Continue the story'
  ])(
    'answers "%s" in the chat, without the picture tool',
    async (request) => {
      expect(await routedTo(request)).not.toContain('generate_image')
    },
    60_000
  )

  it.each([
    'Create 2 images for a noir comic book.',
    'Illustrate this story',
    'Draw a story scene with two children',
    'Make pictures for each scene of this story'
  ])(
    'still offers the picture tool to "%s"',
    async (request) => {
      expect(await routedTo(request)).toContain('generate_image')
    },
    60_000
  )

  // None of these is an example in tool-intent.ts: they show what it makes of a new request.
  it('answers everyday lists, plans, short texts and questions in the chat', async () => {
    const requests = [
      'Make a shopping list for pancakes.',
      'Write a shopping list for a barbecue for eight people',
      'Write an itinerary for a weekend in Lisbon',
      'Turn these notes into a list: milk, eggs, call mum',
      'Write a thank you note to my teacher',
      'How do I open a bank account?',
      'What is a fair price for a hotel in Paris?',
      'Create a meal plan with a shopping list',
      'How do people find cheap hotels?',
      'How do I get a refund from an airline?'
    ]
    const acted: string[] = []
    for (const request of requests) {
      const offered = await routedTo(request)
      if (offered.some((name) => ['web_use', 'computer_use', 'generate_image'].includes(name)))
        acted.push(`${request} -> ${offered.join(', ')}`)
    }
    expect(acted).toEqual([])
  }, 60_000)

  it.each([
    ['web_use', 'Put milk, eggs and flour in my basket on instacart'],
    ['web_use', 'Book a hotel in Rome on booking.com'],
    ['web_use', 'Check my order status on the amazon website'],
    ['computer_use', 'Open Notes and write my shopping list there'],
    ['computer_use', 'Empty the trash'],
    ['generate_image', 'Design a poster for a garden party']
  ])(
    'still offers %s to "%s"',
    async (tool, request) => {
      expect(await routedTo(request)).toContain(tool)
    },
    60_000
  )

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

  it('reads the screen when asked about it, and not for a story', async () => {
    for (const request of [
      'What was I just looking at?',
      'Explain the error on my screen',
      'Translate the text on my screen',
      'Answer the message I am looking at',
      'Draft a reply to the email on my screen',
      'Write a story about what I did today'
    ])
      expect(await routedTo(request), request).toContain('read_screen')
    for (const request of [
      'Write a long story about a fox.',
      'Tell me a bedtime story about a fox',
      'Write a 1500 word story about a lighthouse keeper.'
    ])
      expect(await routedTo(request), request).not.toContain('read_screen')
  }, 60_000)

  it('looks for an attached file in the chat, not on the disk', async () => {
    const tools = [
      ...(await enabledToolSchemas([])).map((tool) => tool.schema),
      ...WORKSPACE_TOOL_SCHEMAS
    ]
    const folderTools = async (request: string, attachedFiles: string[]): Promise<string[]> =>
      (
        await selectChatToolSchemas(request, tools, [], {
          contextSize: 16_384,
          attachedFiles,
          embed,
          semanticWaitMs: 30_000
        })
      ).tools
        .map((tool) => (tool as { function: { name: string } }).function.name)
        .filter((name) => WORKSPACE_TOOL_SCHEMAS.some((schema) => schema.function.name === name))

    const attached = ['harbour-notes.txt']
    for (const request of [
      'Summarise this file in one sentence.',
      'What is the code word in this file?',
      'Read the attached document and list the dates.',
      'Summarise harbour-notes.txt',
      'Who is mentioned in the document?',
      'Translate the document into French'
    ])
      expect(await folderTools(request, attached), request).toEqual([])
    // A place on the disk still means the disk.
    expect(await folderTools('Find the newest PDF in my Downloads folder', attached)).toContain(
      'find_files'
    )
    expect(
      await folderTools('Save a summary of this file to ~/Desktop/summary.txt', attached)
    ).toContain('write_file')
  }, 60_000)

  it('writes a story in the chat, and a file when one is asked for', async () => {
    const tools = [
      ...(await enabledToolSchemas([])).map((tool) => tool.schema),
      ...WORKSPACE_TOOL_SCHEMAS
    ]
    const writesFile = async (request: string): Promise<boolean> =>
      (
        await selectChatToolSchemas(request, tools, [], {
          contextSize: 16_384,
          embed,
          semanticWaitMs: 30_000
        })
      ).tools.some(
        (tool) => (tool as { function: { name: string } }).function.name === 'write_file'
      )
    for (const request of [
      'Write a long story about a fox.',
      'Write a letter to my bank',
      'Create a new poem',
      'Create a new story about a fox',
      'Create a new logo'
    ])
      expect(await writesFile(request), request).toBe(false)
    for (const request of [
      'Write a story about a fox and save it as fox.txt on my Desktop',
      'Create a text file',
      'Create a new file',
      'Add eggs to shopping.md',
      'Create notes.md in ~/work with the meeting notes'
    ])
      expect(await writesFile(request), request).toBe(true)
  }, 60_000)
})
