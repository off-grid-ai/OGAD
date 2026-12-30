/**
 * Switching the gateway's mode loads the chat model again. In Team mode that waits for the streams in
 * flight to finish instead of cutting them. The engine program is the only fake: it records each launch and
 * holds a stream until the test lets it end. The gateway, the engine's lifecycle and the limiters are the
 * production code.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  unusedPort,
  useModelBrain,
  writeGguf,
  type FakeLlamaEngine,
  type ModelBrain
} from './harness/fake-llama-engine'

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-gateway-team-drain-'))
const BIN_DIR = path.join(PROFILE_DIR, 'bin')
const previousDataDir = process.env.OFFGRID_DATA_DIR
const previousBinDir = process.env.OFFGRID_BIN_DIR

vi.mock('electron', () => ({
  app: {
    getPath: () => PROFILE_DIR,
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.0.40'
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

let engine: FakeLlamaEngine
let brain: ModelBrain
let release!: () => void
const released = new Promise<void>((resolve) => (release = resolve))

/** How many chats each launch of the engine was given, oldest first. */
const launchedFor = (): number[] =>
  engine.launches().map(({ args }) => Number(args[args.indexOf('--parallel') + 1]))

let llm: typeof import('../llm').llm
let gateway: typeof import('../model-server')
let gatewayPort: number

beforeAll(async () => {
  process.env.OFFGRID_DATA_DIR = PROFILE_DIR
  process.env.OFFGRID_BIN_DIR = BIN_DIR
  engine = installFakeLlamaEngine(BIN_DIR)
  brain = await useModelBrain(engine, () => ({
    stream: async (write) => {
      write('first')
      await released
      write(' done')
    }
  }))
  const manager = await import('../models-manager')
  ;({ llm } = await import('../llm'))
  gateway = await import('../model-server')
  const model = await manager.importLocalModel(
    writeGguf(path.join(PROFILE_DIR, 'fixtures'), 'drain-model.gguf')
  )
  expect(await manager.setActiveModel(model.id!)).toEqual({ success: true })
  await llm.setSettings({ gatewayMode: 'team' })
  await llm.restart()
  gatewayPort = await unusedPort()
  await gateway.startModelServer(gatewayPort)
}, 60_000)

afterAll(async () => {
  release()
  gateway.stopModelServer()
  llm.stop()
  await (await import('../ogai')).stopOgai()
  await brain.close()
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
  if (previousBinDir === undefined) delete process.env.OFFGRID_BIN_DIR
  else process.env.OFFGRID_BIN_DIR = previousBinDir
})

describe('a mode change in Team mode', () => {
  it('relaunches the engine only after the stream in flight has finished', async () => {
    const [team] = launchedFor()
    expect(launchedFor()).toHaveLength(1)
    expect(team).toBeGreaterThan(1)
    const reply = fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hold this' }] })
    }).then((response) => response.text())
    await vi.waitFor(() => expect(brain.requests).toHaveLength(1), { timeout: 10_000 })

    const switched = llm.setSettings({ gatewayMode: 'single' })
    await new Promise((resolve) => setTimeout(resolve, 400))
    // Still the first engine: loading again waits for the stream.
    expect(launchedFor()).toHaveLength(1)

    release()
    // The stream finished whole, then the engine came back for one chat at a time.
    expect(await reply).toContain('done')
    await switched
    expect(launchedFor()).toEqual([team, 1])
  })
})
