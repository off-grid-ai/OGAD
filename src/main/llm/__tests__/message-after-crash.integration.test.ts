/**
 * The chat engine dies and the next message comes before the app has noticed: OGAI-E starts the model again and the
 * message is answered. The engine programs are the only fake (harness/fake-llama-engine), and this one is really killed.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  processAlive,
  writeGguf,
  type FakeLlamaEngine
} from '../../__tests__/harness/fake-llama-engine'

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-after-crash-'))

vi.mock('electron', () => ({
  app: { getPath: () => PROFILE_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let engine: FakeLlamaEngine
let service: import('../../llm').LLMService

beforeAll(async () => {
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE_DIR)
  vi.stubEnv('OFFGRID_BIN_DIR', fs.mkdtempSync(path.join(PROFILE_DIR, 'no-engines-')))
  const manager = await import('../../models-manager')
  const model = await manager.importLocalModel(
    writeGguf(path.join(PROFILE_DIR, 'fixtures'), 'crash.gguf')
  )
  expect(await manager.setActiveModel(model.id!)).toEqual({ success: true })
  const binDir = fs.mkdtempSync(path.join(PROFILE_DIR, 'bin-'))
  vi.stubEnv('OFFGRID_BIN_DIR', binDir)
  engine = installFakeLlamaEngine(binDir, ['llama', 'llama-cpu'])
  service = (await import('../../llm')).llm
})

afterAll(async () => {
  service.stop()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true })
})

it('answers a message sent right after the chat engine died', async () => {
  await service.init()
  engine.reply({ choices: [{ message: { role: 'assistant', content: 'Still here.' } }] })
  expect(await service.chat('Are you there?')).toBe('Still here.')

  const { pid } = engine.launches().at(-1)!
  process.kill(pid, 'SIGKILL')
  await vi.waitFor(() => expect(processAlive(pid)).toBe(false))

  expect(await service.chat('And now?')).toBe('Still here.')
  expect(engine.launches().at(-1)!.pid).not.toBe(pid)
})

it('moves to the processor when the graphics card has no room to load the model back', async () => {
  const { runChatWithFallback } = await import('../../chat-fallback')
  const { pid, folder } = engine.launches().at(-1)!
  expect(folder).toBe('llama')
  engine.outOfMemory('llama')
  process.kill(pid, 'SIGKILL')
  await vi.waitFor(() => expect(processAlive(pid)).toBe(false))

  const { result } = await runChatWithFallback(() => service.chat('Is there still room?'))
  expect(result).toBe('Still here.')
  expect(engine.launches().at(-1)!.folder).toBe('llama-cpu')
})
