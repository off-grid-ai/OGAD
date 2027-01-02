/**
 * RELEASE_TEST_CHECKLIST #146 - another app's chat engine on this computer never gets in the way.
 *
 * Another app's llama-server is already up and answering. This app loads its own model through OGAI-E,
 * lists only its own models, reports chat as ready, and leaves the other engine alone when it frees its
 * model. The engine program is the only fake (harness/fake-llama-engine).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  processAlive,
  unusedPort,
  writeGguf
} from './harness/fake-llama-engine'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-port-owner-'))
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

let other: ChildProcess
let otherPort = 0
let gateway = 0

async function modelsAt(port: number): Promise<string[]> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/models`)
  const { data = [] } = (await response.json()) as { data?: { id: string }[] }
  return data.map(({ id }) => id)
}

beforeAll(async () => {
  const elsewhere = path.join(root, 'other-app')
  installFakeLlamaEngine(elsewhere)
  installFakeLlamaEngine(path.join(root, 'bin'))
  otherPort = await unusedPort()
  other = spawn(
    path.join(elsewhere, 'llama', 'llama-server'),
    ['-m', 'other-app.gguf', '--port', String(otherPort)],
    { stdio: 'ignore' }
  )
  await vi.waitFor(async () => expect(await modelsAt(otherPort)).toEqual(['other-app.gguf']), {
    timeout: 10_000
  })
  const manager = await import('../models-manager')
  const model = await manager.importLocalModel(writeGguf(path.join(root, 'fixtures'), 'mine.gguf'))
  const chosen = manager.setActiveModel(model.id!)
  gateway = await unusedPort()
  await (await import('../model-server')).startModelServer(gateway)
  expect(await chosen).toEqual({ success: true })
}, 30_000)

afterAll(async () => {
  ;(await import('../model-server')).stopModelServer()
  await (await import('../ogai')).stopOgai()
  other.kill('SIGKILL')
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
  if (previousBinDir === undefined) delete process.env.OFFGRID_BIN_DIR
  else process.env.OFFGRID_BIN_DIR = previousBinDir
  fs.rmSync(root, { recursive: true, force: true })
})

it("runs its own model beside another app's engine, and touches only its own (#146)", async () => {
  const [{ llm }, { getSystemHealth }] = await Promise.all([import('../llm'), import('../setup')])
  await llm.unload()
  expect(await modelsAt(gateway)).not.toContain('other-app.gguf')

  const seen: { ready: boolean; starting: boolean }[] = []
  const off = llm.onHealthInvalidated(() =>
    seen.push({ ready: llm.isReady(), starting: llm.isStarting() })
  )
  await llm.init()
  expect(llm.isReady()).toBe(true)
  expect(seen).toContainEqual({ ready: false, starting: true })
  expect(seen).toContainEqual({ ready: true, starting: false })

  const health = (await getSystemHealth()).components.find(({ id }) => id === 'chat')
  expect(health).toMatchObject({ status: 'ready' })
  expect(health?.port).not.toBe(otherPort)
  const listed = await modelsAt(gateway)
  expect(listed[0]).toBe(llm.activeModelInfo()?.id)
  expect(listed).not.toContain('other-app.gguf')

  await llm.unload()
  expect(seen.at(-1)).toEqual({ ready: false, starting: false })
  off()
  expect(processAlive(other.pid!)).toBe(true)
  expect(await modelsAt(otherPort)).toEqual(['other-app.gguf'])
})

it('stays unloaded once the app is quitting, whatever asks for the model', async () => {
  const { llm } = await import('../llm')
  await llm.init()
  const engine = llm.isReady()
  await llm.close()

  await expect(llm.init()).rejects.toMatchObject({ kind: 'unavailable' })
  await expect(llm.chat('A job cut off by the quit asks again')).rejects.toMatchObject({
    kind: 'unavailable'
  })
  expect({ engine, ready: llm.isReady(), starting: llm.isStarting() }).toEqual({
    engine: true,
    ready: false,
    starting: false
  })
})
