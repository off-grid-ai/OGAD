// "Get faster answers" in the main process: offered where it was shown to help, switched on through the chat engine's
// own settings, and off again when the person's own answers were not faster.
//
// Fakes: Electron, the engine program and the computer's NVIDIA driver. The rule, the settings, the database and the engine owner run for real.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import type * as FsModule from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const profile = vi.hoisted(() => ({ dir: '', nvidia: true }))
// The driver is the kernel's /dev/nvidiaN: every other path is the real disk.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  const readdirSync = ((dir: FsModule.PathLike, ...rest: unknown[]) =>
    String(dir) === '/dev'
      ? ['null', ...(profile.nvidia ? ['nvidia0'] : [])]
      : (actual.readdirSync as (...args: unknown[]) => unknown)(
          dir,
          ...rest
        )) as typeof actual.readdirSync
  const fake = { ...actual, readdirSync }
  return { ...fake, default: fake }
})
vi.mock('electron', () => ({
  app: { getPath: () => profile.dir, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: () => undefined },
  BrowserWindow: { getAllWindows: () => [] }
}))
profile.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-faster-answers-'))
const models = path.join(profile.dir, 'models')
const MODEL = 'Qwen3.5-4B-Q4_K_M.gguf'
const EXTRA = path.join(models, 'qwen35-4b-dflash-Q4_K_M.gguf')
const EXTRA_BYTES = 381_456_064

import { installFakeLlamaEngine, writeGguf } from './harness/fake-llama-engine'
import { forgetDetectedMachine } from '../best-settings'
import { configureRuntime } from '../runtime-env'
import { deleteSetting, getDB } from '../database'
import { llm } from '../llm'
import { stopOgai } from '../ogai'
import {
  acceptFasterAnswers,
  closeFasterAnswers,
  fasterAnswersStatus,
  freeFasterAnswersSpace,
  timeFasterAnswer,
  turnOnFasterAnswers
} from '../faster-answers'

const bin = path.join(profile.dir, 'bin')
process.env.OFFGRID_BIN_DIR = bin
configureRuntime({ dataDir: profile.dir, modelsDir: models })
installFakeLlamaEngine(bin, ['llama', 'llama-cuda'])
// A graphics card with room for both files.
const engine = path.join(bin, 'llama-cuda', 'llama-server')
fs.writeFileSync(engine, fs.readFileSync(engine, 'utf8').replace('8192 MiB', '24576 MiB'))

const answer = (
  tokensPerSecond: number
): { tokensPerSecond: number; tokens: number; seconds: number } => ({
  tokensPerSecond,
  tokens: 400,
  seconds: 400 / tokensPerSecond
})
/** The extra file at its real size, without its bytes. */
const writeExtra = (): void => {
  writeGguf(models, path.basename(EXTRA))
  fs.truncateSync(EXTRA, EXTRA_BYTES)
}

beforeAll(() => {
  writeGguf(models, MODEL)
  writeGguf(models, 'mmproj-Qwen3.5-4B-BF16.gguf')
  fs.writeFileSync(
    path.join(models, 'active-model.json'),
    JSON.stringify({
      id: 'unsloth/Qwen3.5-4B-GGUF',
      primary: MODEL,
      mmproj: 'mmproj-Qwen3.5-4B-BF16.gguf'
    })
  )
})
beforeEach(async () => {
  writeExtra()
  deleteSetting('fasterAnswers')
  await llm.setSettings({ speculativeDecoding: 'off', draftModel: '' })
})
afterAll(async () => {
  await llm.unload()
  await stopOgai()
  getDB().close()
  fs.rmSync(profile.dir, { recursive: true, force: true })
})

it('offers nothing on a computer without an NVIDIA card, where it was not shown to help', async () => {
  profile.nvidia = false
  forgetDetectedMachine()
  expect(await fasterAnswersStatus()).toEqual({ phase: 'none' })
  profile.nvidia = true
  forgetDetectedMachine()
  expect(await fasterAnswersStatus()).toMatchObject({ phase: 'offer' })
})

it('names the size of the download, or that there is none', async () => {
  expect(await fasterAnswersStatus()).toEqual({ phase: 'offer', downloadBytes: 0 })
  fs.rmSync(EXTRA)
  expect(await fasterAnswersStatus()).toEqual({ phase: 'offer', downloadBytes: EXTRA_BYTES })
})

it('switches on after a yes and stays on when the answers were faster', async () => {
  expect(await turnOnFasterAnswers()).toMatchObject({ phase: 'offer' })
  expect(await acceptFasterAnswers(answer(100))).toEqual({ phase: 'ready' })
  expect(await turnOnFasterAnswers()).toEqual({ phase: 'trying' })
  expect(llm.getSettings()).toMatchObject({
    speculativeDecoding: 'dflash',
    draftModel: path.basename(EXTRA),
    speculativeDraftMax: 3
  })
  expect(await timeFasterAnswer(answer(144))).toEqual({ phase: 'faster', percent: 44 })
  expect(llm.getSettings().speculativeDecoding).toBe('dflash')
  await closeFasterAnswers()
  expect(await fasterAnswersStatus()).toEqual({ phase: 'none' })
})

it('switches off after three answers that were no faster, and deletes the file only when asked', async () => {
  await acceptFasterAnswers(answer(100))
  await turnOnFasterAnswers()
  expect(await timeFasterAnswer(answer(98))).toEqual({ phase: 'trying' })
  // Too short to time: it doesn't count.
  expect(await timeFasterAnswer({ ...answer(400), tokens: 10 })).toEqual({ phase: 'trying' })
  expect(await timeFasterAnswer(answer(101))).toEqual({ phase: 'trying' })
  expect(await timeFasterAnswer(answer(97))).toEqual({
    phase: 'not_faster',
    spaceBytes: EXTRA_BYTES
  })
  expect(llm.getSettings().speculativeDecoding).toBe('off')
  expect(fs.existsSync(EXTRA)).toBe(true)
  expect(await freeFasterAnswersSpace()).toEqual({ phase: 'none' })
  expect(fs.existsSync(EXTRA)).toBe(false)
  expect(fs.existsSync(path.join(models, MODEL))).toBe(true)
})

it('leaves a choice made in Settings alone, and remembers Not now', async () => {
  await llm.setSettings({ speculativeDecoding: 'dflash', draftModel: path.basename(EXTRA) })
  expect(await fasterAnswersStatus()).toEqual({ phase: 'none' })
  await llm.setSettings({ speculativeDecoding: 'off' })
  expect(await fasterAnswersStatus()).toMatchObject({ phase: 'offer' })
  await closeFasterAnswers(answer(100))
  expect(await fasterAnswersStatus()).toEqual({ phase: 'none' })
  // Settings still has it, and compares with the speed they had.
  expect(await fasterAnswersStatus(true)).toMatchObject({ phase: 'offer' })
  expect(await acceptFasterAnswers()).toEqual({ phase: 'ready' })
  await turnOnFasterAnswers()
  expect(await timeFasterAnswer(answer(150))).toEqual({ phase: 'faster', percent: 50 })
})
