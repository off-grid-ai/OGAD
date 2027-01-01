/**
 * Freeing the chat model while it writes, through the real OGAI-E. Like the real engine service, the fake one frees a
 * busy model only when it has finished, and this model never finishes by itself.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  useModelBrain,
  writeGguf,
  type ModelBrain
} from '../../__tests__/harness/fake-llama-engine'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-free-answering-'))
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

/** The engine is given 9 seconds to free a model, so this is far from waiting for that. */
const AT_ONCE_MS = 4_000

let brain: ModelBrain
let service: import('../../llm').LLMService

beforeAll(async () => {
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
  vi.stubEnv('OFFGRID_BIN_DIR', path.join(PROFILE, 'bin'))
  vi.stubEnv('OFFGRID_RESOURCE_DIR', undefined)
  const engine = installFakeLlamaEngine(path.join(PROFILE, 'bin'), ['llama', 'llama-cpu'])
  const untilHungUp = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => signal.addEventListener('abort', () => resolve()))
  brain = await useModelBrain(engine, async ({ body, signal }) => {
    if (!body.stream) await untilHungUp(signal)
    return {
      stream: async (write) => {
        write('Once upon a time')
        await untilHungUp(signal)
      }
    }
  })
  const manager = await import('../../models-manager')
  const model = await manager.importLocalModel(writeGguf(path.join(PROFILE, 'files'), 'story.gguf'))
  expect(await manager.setActiveModel(model.id!)).toEqual({ success: true })
  const { LLMService } = await import('../../llm')
  service = new LLMService()
})

afterAll(async () => {
  await (await import('../../ogai')).stopOgai()
  await brain.close()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

async function freed(free: () => Promise<unknown>): Promise<number> {
  const began = Date.now()
  await free()
  return Date.now() - began
}

it('ends the answer being written, keeps its words, and frees the model at once', async () => {
  let started = (): void => undefined
  const firstWords = new Promise<void>((resolve) => (started = resolve))
  const answer = service.chatStream('A long story', [], () => started())
  await firstWords
  const took = await freed(async () =>
    expect(await service.unload()).toMatchObject({ stopped: true })
  )
  expect(took).toBeLessThan(AT_ONCE_MS)
  expect((await answer).content).toBe('Once upon a time')
})

it('ends a request nobody is watching as well, when the app quits', async () => {
  const asked = brain.requests.length
  const suggestion = service.chatMessages([{ role: 'user', content: 'What next?' }])
  const ended = expect(suggestion).rejects.toThrow()
  await vi.waitFor(() => expect(brain.requests.length).toBe(asked + 1), { timeout: 10_000 })
  expect(await freed(() => service.close())).toBeLessThan(AT_ONCE_MS)
  await ended
})
