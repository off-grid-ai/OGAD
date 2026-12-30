/**
 * New engines on this computer (the NVIDIA pack arrives) mean OGAI-E starts again on them, but never under work that
 * is running. The SDK, OGAI-E's server and the app's one door to it are real; only the engine programs are fake.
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
} from './harness/fake-llama-engine'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-engines-change-'))
const PACK = path.join(PROFILE, 'pack')
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let brain: ModelBrain
let answer: (text: string) => void
let door: typeof import('../ogai')

beforeAll(async () => {
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
  vi.stubEnv('OFFGRID_RESOURCE_DIR', undefined)
  vi.stubEnv('OFFGRID_PERFORMANCE_PACK_BIN', PACK)
  const engine = installFakeLlamaEngine(path.join(PROFILE, 'bin'), ['llama', 'llama-cpu'])
  brain = await useModelBrain(engine, () => new Promise<string>((resolve) => (answer = resolve)))
  door = await import('../ogai')
  const ai = await door.ogai()
  await ai.pull('chat', { recipe: 'llamacpp', checkpoint: writeGguf(PROFILE, 'chat.gguf') })
  await ai.load('chat')
})

afterAll(async () => {
  await door.stopOgai()
  await brain.close()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

it('running work keeps its engines, and the next quiet moment brings the new ones', async () => {
  const before = await door.ogaiAddress()
  const reply = fetch(`${before.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${before.key}` },
    body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'hello' }] })
  })
  await vi.waitFor(() => expect(brain.requests).toHaveLength(1), { timeout: 5000 })
  fs.mkdirSync(path.join(PACK, 'llama-cuda'), { recursive: true })
  const name = `llama-server${process.platform === 'win32' ? '.exe' : ''}`
  fs.copyFileSync(
    path.join(PROFILE, 'bin', 'llama', 'llama-server'),
    path.join(PACK, 'llama-cuda', name)
  )

  await door.useCurrentEngines()
  expect(await door.ogaiAddress()).toEqual(before)
  answer('still here')
  expect(await (await reply).text()).toContain('still here')

  // Quiet now. Whoever asks while the old engines stop gets the new ones, and everyone the same.
  const [, one, other] = await Promise.all([
    door.useCurrentEngines(),
    door.ogaiAddress(),
    door.ogaiAddress()
  ])
  expect(await door.ogaiAddress()).not.toEqual(before)
  expect([before.key, (await door.ogaiAddress()).key]).toContain(one.key)
  expect(other).toEqual(one)
  expect(await fetch(before.url).catch(() => 'gone')).toBe('gone')
})
