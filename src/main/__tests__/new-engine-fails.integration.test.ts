/**
 * A new engine from the engine store that fails before its first answer: chat carries on, on the engine the app came
 * with, and the failed one is not used or fetched again. One that has answered keeps its place when something later goes
 * wrong. The SDK, OGAI-E's server and the app's own code are real; only the engine programs are fake.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  writeGguf,
  type FakeLlamaEngine
} from './harness/fake-llama-engine'
import { installOgaiEngines } from './harness/fake-ogai-engines'
import { activeEngineRoots, useEngineRoots, writeEngineRecord } from '../engine-record'
import type { OgaiServer } from '../llm/ogai-server'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-new-engine-'))
const ROOT = path.join(PROFILE, 'engines')
const VERSION = 'b99999-ogai1'
const FOLDER = `linux-ogai-vulkan-${VERSION}`
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let shipped: FakeLlamaEngine
let door: typeof import('../ogai')
let chat: OgaiServer
const stopped = vi.fn()

/** The new engine's own copy of llama-server, so it can be broken by itself. */
const newProgram = path.join(PROFILE, 'new-bin', 'llama', 'llama-server')
const newEngine = path.join(ROOT, FOLDER, 'engine')
const breakProgram = (program: string, says = 'Illegal instruction'): void =>
  fs.writeFileSync(program, `#!/bin/sh\necho "${says}" >&2\nexit 132\n`, { mode: 0o755 })
const model = (): { path: string } => ({ path: writeGguf(PROFILE, 'chat.gguf') })
const ask = (): Promise<string> =>
  chat.post(JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }))
const record = (): { engines: object; failed?: object } =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'installed.json'), 'utf8'))

beforeEach(async () => {
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
  vi.stubEnv('OFFGRID_RESOURCE_DIR', undefined)
  vi.stubEnv('OFFGRID_ENGINE_ROOTS', '')
  shipped = installFakeLlamaEngine(path.join(PROFILE, 'bin'))
  shipped.reply({ choices: [{ message: { role: 'assistant', content: 'still here' } }] })
  fs.cpSync(path.join(PROFILE, 'bin', 'llama'), path.dirname(newProgram), { recursive: true })
  installOgaiEngines(newEngine, path.join(PROFILE, 'new-bin'))
  writeEngineRecord(ROOT, {
    platform: 'linux',
    engines: { 'ogai-vulkan': { version: VERSION, folder: FOLDER } }
  })
  useEngineRoots(
    activeEngineRoots(ROOT, (await import('../engine-record')).readEngineRecord(ROOT), undefined)
  )
  door = await import('../ogai')
  const { OgaiServer: Server } = await import('../llm/ogai-server')
  chat = new Server({ stopped, deviceFault: () => {}, changed: () => {} })
})

afterEach(async () => {
  chat.kill()
  await door.stopOgai()
  stopped.mockReset()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

it('a new engine service that does not start is left for the one the app came with', async () => {
  breakProgram(path.join(newEngine, 'lemond'))
  expect(await chat.start(model(), {})).not.toBeNull()
  expect(await ask()).toContain('still here')
  expect(record()).toEqual({
    platform: 'linux',
    engines: {},
    failed: { 'ogai-vulkan': VERSION }
  })
})

it('a new engine that can not load the first model is left, and that load still succeeds', async () => {
  breakProgram(newProgram)
  expect(await chat.start(model(), {})).not.toBeNull()
  expect(await ask()).toContain('still here')
  expect(shipped.launches()).not.toHaveLength(0)
  expect(record().failed).toEqual({ 'ogai-vulkan': VERSION })
})

it('an engine that has answered keeps its place when a later load fails', async () => {
  fs.writeFileSync(
    path.join(PROFILE, 'new-bin', 'reply.json'),
    JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'from the new one' } }] })
  )
  expect(await chat.start(model(), {})).not.toBeNull()
  expect(await ask()).toContain('from the new one')
  await chat.terminate()
  breakProgram(newProgram)
  expect(await chat.start(model(), {})).toBeNull()
  expect(record()).toMatchObject({
    engines: { 'ogai-vulkan': { version: VERSION, answered: true } }
  })
  expect(record().failed).toBeUndefined()
})

it('a model newer than the app says to update Off Grid AI, the app people have', async () => {
  const tooNew = "error loading model: unknown model architecture: 'gemma9'"
  breakProgram(newProgram, tooNew)
  breakProgram(path.join(PROFILE, 'bin', 'llama', 'llama-server'), tooNew)
  expect(await chat.start(model(), {})).toBeNull()
  expect(chat.loadFailure()).toMatchObject({
    code: 'engine_outdated',
    reason: expect.stringContaining('Update Off Grid AI')
  })
})
