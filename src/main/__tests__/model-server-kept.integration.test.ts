/**
 * Keeping several chat models loaded: the person picks a set, and each one answers by its id without the others leaving
 * memory. The gateway, the SDK and OGAI-E are real; the engine program is the only fake (harness/fake-llama-engine).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  processAlive,
  unusedPort,
  writeGguf,
  type FakeLlamaEngine
} from './harness/fake-llama-engine'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-kept-'))
const previousDataDir = process.env.OFFGRID_DATA_DIR
const previousBinDir = process.env.OFFGRID_BIN_DIR
process.env.OFFGRID_DATA_DIR = path.join(root, 'data')
process.env.OFFGRID_BIN_DIR = path.join(root, 'bin')

vi.mock('electron', () => ({
  app: {
    getPath: () => path.join(root, 'data'),
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getVersion: () => 'test'
  },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let engine: FakeLlamaEngine
let keep: typeof import('../model-server/keep-loaded')
let gateway = ''
const ids: string[] = []

const ask = (model: string): Promise<Response> =>
  fetch(`${gateway}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] })
  })
const statuses = async (): Promise<string[]> =>
  (await keep.keepLoadedState()).models.map(({ status }) => status)
const running = (): number => engine.launches().filter(({ pid }) => processAlive(pid)).length

beforeAll(async () => {
  engine = installFakeLlamaEngine(path.join(root, 'bin'))
  const manager = await import('../models-manager')
  for (const name of ['one', 'two', 'three']) {
    const model = await manager.importLocalModel(
      writeGguf(path.join(root, 'fixtures'), `${name}.gguf`)
    )
    ids.push(model.id!)
  }
  keep = await import('../model-server/keep-loaded')
  const port = await unusedPort()
  gateway = `http://127.0.0.1:${port}`
  await (await import('../model-server')).startModelServer(port)
}, 30_000)

afterAll(async () => {
  ;(await import('../model-server')).stopModelServer()
  await (await import('../ogai')).stopOgai()
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
  if (previousBinDir === undefined) delete process.env.OFFGRID_BIN_DIR
  else process.env.OFFGRID_BIN_DIR = previousBinDir
  fs.rmSync(root, { recursive: true, force: true })
})

describe('models kept loaded', () => {
  it('shows what a set takes before anything loads', async () => {
    const { plan, models } = await keep.keepLoadedState(ids)
    expect(plan.fits).toBe(true)
    expect(plan.models.map(({ model }) => model)).toEqual(ids)
    expect(models.every(({ status }) => status === 'unloaded')).toBe(true)
    expect(running()).toBe(0)
  })

  it('keeps every picked model in memory while each answers by its id', async () => {
    const state = await keep.setKeptModels(ids)
    expect(state.router).toMatchObject({ state: 'running', message: null })
    expect(state.models.map(({ status }) => status)).toEqual(['loaded', 'loaded', 'loaded'])
    const launched = engine.launches().length
    for (const id of ids) expect((await ask(id)).status).toBe(200)
    expect(running()).toBe(3)
    expect(engine.launches()).toHaveLength(launched)
  })

  it('brings one back that stopped, and leaves the others alone', async () => {
    const before = engine.launches().filter(({ pid }) => processAlive(pid))
    process.kill(before[0]!.pid, 'SIGKILL')
    await vi.waitFor(async () => expect(await statuses()).toContain('loading'), { timeout: 10_000 })
    await vi.waitFor(async () => expect(await statuses()).toEqual(Array(3).fill('loaded')), {
      timeout: 15_000
    })
    for (const { pid } of before.slice(1)) expect(processAlive(pid)).toBe(true)
  }, 30_000)

  it('gives the memory back when the set is emptied', async () => {
    expect((await keep.setKeptModels([])).router.state).toBe('off')
    expect(running()).toBe(0)
  })
})
