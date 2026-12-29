/**
 * A /v1/run request plans a device; the chat server already running on another one starts again there.
 * On the Lunar Lake laptop an NPU request loaded chat on the NPU and the next request without a device
 * (planned on the Arc GPU) kept running on the NPU. Here the same move runs on this machine's ladder
 * (its GPU, then CPU): the llama-server executable is the only fake (harness/fake-llama-engine); the
 * engine ladder, spawn, health polling, restart and the request's own preference are the production code.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  processAlive,
  unusedPort,
  writeGguf,
  type FakeLlamaEngine
} from '../../__tests__/harness/fake-llama-engine'

/** The GPU this machine's `llama` engine runs on. */
const GPU = process.platform === 'darwin' ? 'metal' : 'vulkan'
const LAUNCH = { timeout: 10_000 }
const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-device-move-'))
const previousDataDir = process.env.OFFGRID_DATA_DIR
const previousBinDir = process.env.OFFGRID_BIN_DIR

vi.mock('electron', () => ({
  app: { getPath: () => PROFILE_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let engine: FakeLlamaEngine
let service: import('../../llm').LLMService

beforeAll(async () => {
  process.env.OFFGRID_DATA_DIR = PROFILE_DIR
  process.env.OFFGRID_BIN_DIR = fs.mkdtempSync(path.join(PROFILE_DIR, 'no-engines-'))
  const manager = await import('../../models-manager')
  const model = await manager.importLocalModel(writeGguf(path.join(PROFILE_DIR, 'fixtures'), 'move.gguf'))
  expect(await manager.setActiveModel(model.id!)).toEqual({ success: true })
  const binDir = fs.mkdtempSync(path.join(PROFILE_DIR, 'bin-'))
  process.env.OFFGRID_BIN_DIR = binDir
  engine = installFakeLlamaEngine(binDir, ['llama', 'llama-cpu'])
  const { LLMService } = await import('../../llm')
  service = new LLMService()
  ;(service as unknown as { port: number }).port = await unusedPort()
})

afterEach(() => {
  for (const { pid } of engine.launches()) if (processAlive(pid)) process.kill(pid, 'SIGKILL')
})

afterAll(async () => {
  service.stop()
  ;(await import('../../llm')).llm.stop()
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
  if (previousBinDir === undefined) delete process.env.OFFGRID_BIN_DIR
  else process.env.OFFGRID_BIN_DIR = previousBinDir
})

describe('a request that plans another device', () => {
  it('starts the running chat server again on the device the next request planned', async () => {
    const { withRequestBackendPreference } = await import('../../backend-preferences')
    // The first request asks for the CPU: the server starts there.
    await withRequestBackendPreference('llm', 'cpu', () => service.init())
    await vi.waitFor(() => expect(service.isReady()).toBe(true), LAUNCH)
    expect(engine.launches().map(({ folder }) => folder)).toEqual(['llama-cpu'])

    // Outside a request nothing moves it, whatever the saved setting says.
    expect(await service.offRequestedBackend()).toBe(false)
    // The same device again: it stays.
    expect(await withRequestBackendPreference('llm', 'cpu', () => service.offRequestedBackend())).toBe(false)

    // The next request plans the GPU: the server is on another device, so it starts again there.
    const moved = await withRequestBackendPreference('llm', GPU, async () => {
      const move = await service.offRequestedBackend()
      if (move) await service.restart()
      return move
    })
    expect(moved).toBe(true)
    expect(engine.launches().map(({ folder }) => folder)).toEqual(['llama-cpu', 'llama'])
    expect(processAlive(engine.launches()[0]!.pid)).toBe(false)
    expect(service.gpuBackend()).toBe(GPU)
    expect(await withRequestBackendPreference('llm', GPU, () => service.offRequestedBackend())).toBe(false)
  })
})
