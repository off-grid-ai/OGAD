// Whisper through the app's one call: the app's transcription, the SDK and OGAI-E's server are real; only the Whisper
// program under them is a stand-in.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HINDI_SCRIPT_RECOVERY_MESSAGE } from '../../shared/transcription-recovery'
import {
  installFakeWhisper,
  spokenWav,
  wavOf,
  type FakeWhisperEngine
} from './harness/fake-whisper-engine'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-whisper-'))
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let whisper: FakeWhisperEngine
let app: typeof import('../transcription/ogai-transcription')
let stt: typeof import('../transcription/select').sttRuntime
let residency: typeof import('../runtime-residency')
let door: typeof import('../ogai')
const models = path.join(PROFILE, 'models')

function file(name: string, bytes: Uint8Array): string {
  const at = path.join(PROFILE, name)
  fs.writeFileSync(at, bytes)
  return at
}
const installed = (...names: string[]): void => {
  for (const old of fs.readdirSync(models))
    if (!names.includes(old)) fs.rmSync(path.join(models, old))
  for (const name of names) fs.writeFileSync(path.join(models, name), 'weights'.repeat(1000))
}
const heardBy = (): string[] => whisper.requests().map(({ model }) => model)
beforeAll(async () => {
  // With 16 GB of memory two recordings run at once, and with less only one: these run as a 16 GB computer anywhere.
  vi.spyOn(os, 'totalmem').mockReturnValue(16 * 2 ** 30)
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
  vi.stubEnv('OFFGRID_PERFORMANCE_PACK_BIN', undefined)
  const { configureRuntime } = await import('../runtime-env')
  fs.mkdirSync(models, { recursive: true })
  const bin = path.join(PROFILE, 'bin')
  whisper = installFakeWhisper(bin, 'Hello there')
  configureRuntime({ dataDir: PROFILE, binRoots: [bin], modelsDir: models })
  app = await import('../transcription/ogai-transcription')
  stt = (await import('../transcription/select')).sttRuntime
  residency = await import('../runtime-residency')
  door = await import('../ogai')
})

beforeEach(async () => {
  whisper.release()
  whisper.hears('Hello there')
  installed('ggml-base.bin')
  await stt.evict()
  fs.rmSync(path.join(PROFILE, 'bin', 'whisper', 'requests.log'), { force: true })
})

afterAll(async () => {
  await door.stopOgai()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('Whisper through OGAI-E', () => {
  it('turns a recording into text, with the words and language the person gave', async () => {
    const said = await app.whisperTranscription.transcribe(
      { path: file('a.wav', spokenWav()) },
      { language: 'de', prompt: 'Mentora' }
    )
    expect(said).toEqual({ text: 'Hello there', language: 'de' })
    expect(whisper.requests()).toMatchObject([{ language: 'de', prompt: 'Mentora' }])
  })

  it('gives each part its time when a meeting asks', async () => {
    whisper.hears({ 'ggml-base.bin': ['Hello', 'there'] })
    const said = await app.whisperTranscription.transcribe(
      { path: file('a.wav', spokenWav()) },
      { timestamps: true }
    )
    expect(said.segments).toEqual([
      { start: 0, end: 1, text: 'Hello' },
      { start: 1, end: 2, text: 'there' }
    ])
  })

  it('writes nothing for a silent track, and runs no engine for it', async () => {
    whisper.hears('You')
    const quiet = { path: file('quiet.wav', wavOf({ seconds: 5, spoken: false })) }
    expect(
      await app.whisperTranscription.transcribe(quiet, { timestamps: true, language: 'en' })
    ).toEqual({
      text: '',
      segments: [],
      language: 'en'
    })
    expect(await app.whisperTranscription.transcribe(quiet)).toEqual({
      text: '',
      language: undefined
    })
    expect(whisper.requests()).toEqual([])
    const heard = await app.whisperTranscription.transcribe(quiet, { suppressNonSpeech: false })
    expect(heard.text).toBe('You')
  })

  it('asks a bigger model already here when a small one writes Hindi in another script', async () => {
    installed('ggml-base.bin', 'ggml-medium.bin', 'ggml-large.en.bin')
    whisper.hears({
      'ggml-base.bin': 'Thalo, How are you?',
      'ggml-medium.bin': 'नमस्ते, आप कैसे हैं?'
    })
    const said = await app.whisperTranscription.transcribe(
      { path: file('a.wav', spokenWav()) },
      { language: 'hi', model: 'ggml-base.bin' }
    )
    expect(said.text).toBe('नमस्ते, आप कैसे हैं?')
    expect(heardBy()).toEqual(['ggml-base.bin', 'ggml-medium.bin'])
  })

  it('says which model to get when no bigger one is here', async () => {
    whisper.hears('Thalo, How are you?')
    await expect(
      app.whisperTranscription.transcribe(
        { path: file('a.wav', spokenWav()) },
        { language: 'hi', model: 'ggml-base.bin' }
      )
    ).rejects.toThrow(HINDI_SCRIPT_RECOVERY_MESSAGE)
  })

  it('stops when the person cancels, and the next recording still works', async () => {
    whisper.hold()
    const cancel = new AbortController()
    const wav = file('a.wav', spokenWav())
    const first = app.whisperTranscription.transcribe({ path: wav }, { signal: cancel.signal })
    const stopped = expect(first).rejects.toThrow()
    await vi.waitFor(() => expect(whisper.requests()).toHaveLength(1), { timeout: 5000 })
    cancel.abort()
    await stopped
    // The engine stopped working on it: it saw the caller go, or was itself stopped to free its memory.
    await vi.waitFor(() => expect(whisper.log().at(-1)?.event).toMatch(/^(left|freed)$/), {
      timeout: 5000
    })
    expect(whisper.log().filter(({ event }) => event === 'end')).toEqual([])
    whisper.release()
    expect((await app.whisperTranscription.transcribe({ path: wav })).text).toBe('Hello there')
  })

  it('frees the model after use, or keeps it, as the memory setting says', async () => {
    const wav = file('a.wav', spokenWav())
    const freed = (): number => whisper.log().filter(({ event }) => event === 'freed').length
    residency.setResidencyMode('stt', 'resident')
    await app.whisperTranscription.transcribe({ path: wav })
    await app.whisperTranscription.transcribe({ path: wav })
    expect(freed()).toBe(0)
    expect(stt.footprintMB!()).toBeGreaterThan(0)
    residency.setResidencyMode('stt', 'on-demand')
    // Two at once: the first to end leaves the model for the other. Each was heard by a copy of its own, and both go.
    whisper.hold()
    const before = whisper.requests().length
    const both = [1, 2].map(() => app.whisperTranscription.transcribe({ path: wav }))
    await vi.waitFor(() => expect(whisper.requests()).toHaveLength(before + 2), { timeout: 5000 })
    whisper.release()
    await Promise.all(both)
    await vi.waitFor(() => expect(freed()).toBe(2), { timeout: 5000 })
    expect(stt.footprintMB!()).toBe(0)
    expect((await app.whisperTranscription.transcribe({ path: wav })).text).toBe('Hello there')
  })

  // The pack people already have: Linux calls its folder whisper-cuda, Windows calls it whisper.
  it.each(['whisper-cuda', 'whisper'])('hears with the NVIDIA pack in %s', async (folder) => {
    const pack = path.join(PROFILE, `pack-${folder}`)
    const name = `whisper-server${process.platform === 'win32' ? '.exe' : ''}`
    fs.mkdirSync(path.join(pack, folder), { recursive: true })
    fs.copyFileSync(
      path.join(PROFILE, 'bin', 'whisper', 'whisper-server'),
      path.join(pack, folder, name)
    )
    fs.writeFileSync(path.join(pack, folder, 'heard.json'), '"Heard on the card"')
    await door.stopOgai()
    vi.stubEnv('OFFGRID_PERFORMANCE_PACK_BIN', pack)
    try {
      const { text } = await app.whisperTranscription.transcribe({
        path: file('a.wav', spokenWav())
      })
      expect(text).toBe('Heard on the card')
    } finally {
      await door.stopOgai()
      vi.stubEnv('OFFGRID_PERFORMANCE_PACK_BIN', undefined)
    }
  })
})
