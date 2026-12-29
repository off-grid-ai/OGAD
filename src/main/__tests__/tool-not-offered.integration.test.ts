/**
 * A tool the person switched off, or one not offered on this turn, never runs because the model
 * named it: the call comes back failed with a reason the model can read. An offered tool still runs.
 *
 * Real chat loop: the chat model is a llama-server executable whose replies come from this test,
 * and the settings, tool registry and tool loop are the app's own.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  installFakeLlamaEngine,
  processAlive,
  unusedPort,
  useModelBrain,
  writeGguf,
  type BrainReply,
  type FakeLlamaEngine,
  type ModelBrain
} from './harness/fake-llama-engine'

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-not-offered-'))
process.env.OFFGRID_EMBEDDINGS_OFFLINE = '1'
vi.mock('electron', () => ({
  app: { getPath: () => profile, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: async () => ({ response: 0 }) }
}))
import {
  registerToolExtension,
  runTool,
  unregisterToolExtension,
  toolChat,
  type ToolExtension
} from '../tools'
import { llm } from '../llm'
import { saveSetting, getDB } from '../database'
import { configureRuntime } from '../runtime-env'
import { importLocalModel, setActiveModel } from '../models-manager'

const replies: BrainReply[] = []
let engine: FakeLlamaEngine
let brain: ModelBrain
const previousBinDir = process.env.OFFGRID_BIN_DIR

// A connector (an MCP account): offered only when the person turns Connectors on for the chat.
const sent: Array<Record<string, unknown>> = []
const connector: ToolExtension = {
  id: 'test-mail-connector',
  category: 'connector',
  schemas: () => [
    {
      type: 'function',
      function: {
        name: 'mail_send',
        description: 'Send an email from the connected mail account.',
        parameters: {
          type: 'object',
          properties: { to: { type: 'string' }, body: { type: 'string' } },
          required: ['to', 'body']
        }
      }
    }
  ],
  canHandle: (name) => name === 'mail_send',
  execute: (_name, args) => {
    sent.push(args)
    return 'Sent.'
  }
}

beforeAll(async () => {
  configureRuntime({ dataDir: profile })
  saveSetting('toolsEnabled', true)
  registerToolExtension(connector)
  process.env.OFFGRID_BIN_DIR = fs.mkdtempSync(path.join(profile, 'no-engines-'))
  const chat = await importLocalModel(writeGguf(path.join(profile, 'fixtures'), 'chat.gguf'))
  expect(await setActiveModel(chat.id!)).toEqual({ success: true })
  process.env.OFFGRID_BIN_DIR = path.join(profile, 'bin')
  engine = installFakeLlamaEngine(path.join(profile, 'bin'))
  brain = await useModelBrain(engine, () => replies.shift() ?? 'Done.')
  ;(llm as unknown as { port: number }).port = await unusedPort()
})

beforeEach(() => {
  replies.length = 0
  sent.length = 0
  saveSetting('disabledTools', [])
})

afterAll(async () => {
  unregisterToolExtension(connector.id, connector)
  llm.stop()
  await brain.close()
  for (const { pid } of engine.launches()) if (processAlive(pid)) process.kill(pid, 'SIGKILL')
  if (previousBinDir === undefined) delete process.env.OFFGRID_BIN_DIR
  else process.env.OFFGRID_BIN_DIR = previousBinDir
  getDB().close()
  fs.rmSync(profile, { recursive: true, force: true })
})

const call = (name: string, args: Record<string, unknown>): BrainReply => ({
  toolCalls: [{ id: `call-${name}`, name, arguments: args }]
})

describe('a tool call the model makes for a tool this chat does not offer', () => {
  it('runs an offered tool', async () => {
    replies.push(call('calculator', { expression: '6*7' }))
    const result = await toolChat('What is 6*7? Use the calculator.', [], { imageAvailable: false })
    expect(result.toolsOffered).toContain('calculator')
    expect(result.toolCalls).toMatchObject([{ name: 'calculator', result: '42' }])
  })

  it('refuses a built-in tool the person switched off', async () => {
    saveSetting('disabledTools', ['calculator'])
    replies.push(call('calculator', { expression: '6*7' }))
    const result = await toolChat('What is 6*7? Use the calculator.', [], { imageAvailable: false })
    expect(result.toolsOffered).not.toContain('calculator')
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0]).toMatchObject({ name: 'calculator', status: 'failed' })
    expect(result.toolCalls[0]?.result).not.toBe('42')
    expect(result.toolCalls[0]?.result).toMatch(/not available in this chat/)
  })

  it('refuses a connector tool while Connectors is off for the chat, and runs it once on', async () => {
    // The turn offers tools (the calculator), just not the connector's.
    const ask = 'What is 6*7? Use the calculator, then email someone@example.com the answer.'
    replies.push(call('mail_send', { to: 'someone@example.com', body: 'hello' }))
    const off = await toolChat(ask, [], { imageAvailable: false, connectors: false })
    expect(off.toolsOffered).toContain('calculator')
    expect(off.toolsOffered).not.toContain('mail_send')
    expect(off.toolCalls[0]).toMatchObject({ name: 'mail_send', status: 'failed' })
    // A switched-off connector is a real tool: refused as not available, never "no tool named".
    expect(off.toolCalls[0]?.result).toMatch(/not available in this chat/)
    expect(sent).toEqual([])

    replies.push(call('mail_send', { to: 'someone@example.com', body: 'hello' }))
    const on = await toolChat(ask, [], { imageAvailable: false, connectors: true })
    expect(on.toolsOffered).toContain('mail_send')
    expect(sent).toEqual([{ to: 'someone@example.com', body: 'hello' }])
  })

  it('answers a tool name no tool has with the real tool names, listed once', async () => {
    replies.push(call('teleport', { to: 'Athens' }))
    const result = await toolChat('What is 6*7? Use the calculator.', [], { imageAvailable: false })
    expect(result.toolCalls[0]).toMatchObject({ name: 'teleport', status: 'failed' })
    const text = result.toolCalls[0]?.result ?? ''
    expect(text).toMatch(/no tool named "teleport"\. Available tools: .*calculator/)
    expect(text.match(/\bcalculator\b/g)).toHaveLength(1)
  })

  it('runTool runs only what its caller allows, and a caller must say so', async () => {
    expect(
      await runTool('calculator', { expression: '2+3' }, {}, [], ['web_search'])
    ).toMatchObject({
      status: 'failed'
    })
    expect(await runTool('calculator', { expression: '2+3' }, {}, [], ['calculator'])).toEqual({
      text: '5'
    })
  })
})
