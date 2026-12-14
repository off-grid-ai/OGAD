/**
 * Piper voice downloads: a damaged download is never kept, and two preparations of the same voice
 * at once each clean up only their own file. Hugging Face is a local host (the network boundary);
 * the downloader and its checks are real.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PIPER_VOICE_REPOSITORY, piperVoice } from '@offgrid/speech'
import { startFakeDownloadHost, type FakeDownloadHost } from './harness/fake-download-host'
import { preparePiper, piperVoiceOnDisk } from '../tts-piper'

const VOICE_ID = 'piper:de_DE-thorsten-medium'
const voice = piperVoice(VOICE_ID)!
const repository = new URL(PIPER_VOICE_REPOSITORY)
const modelPath = `${repository.pathname}${voice.file}`
const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-piper-'))
const dirs = { modelsDir, readDirectories: [modelsDir] }
let host: FakeDownloadHost

beforeAll(async () => {
  host = await startFakeDownloadHost({
    // Bytes whose md5 is not the repository's: what a cut or corrupted transfer looks like.
    [modelPath]: { bytes: Buffer.alloc(64 * 1024, 7) },
    [`${modelPath}.json`]: { bytes: Buffer.from('{"audio":{"sample_rate":22050}}') }
  })
  vi.stubGlobal('fetch', host.fetchFor(repository.origin))
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await host.close()
  fs.rmSync(modelsDir, { recursive: true, force: true })
})

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
}

describe('a Piper voice download', () => {
  it('refuses a damaged download and keeps none of it', async () => {
    await expect(preparePiper(VOICE_ID, dirs)).rejects.toThrow('The voice download was damaged')
    expect(piperVoiceOnDisk(VOICE_ID, dirs)).toBe(false)
    expect(filesUnder(modelsDir).filter((name) => name.endsWith('.onnx') || name.includes('.part'))).toEqual([])
  })

  it('two preparations at once each fail on their own bytes and leave nothing half-written', async () => {
    const before = host.requests.filter((request) => request.path === modelPath).length
    const results = await Promise.allSettled([preparePiper(VOICE_ID, dirs), preparePiper(VOICE_ID, dirs)])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(host.requests.filter((request) => request.path === modelPath).length - before).toBe(2)
    expect(piperVoiceOnDisk(VOICE_ID, dirs)).toBe(false)
    expect(filesUnder(modelsDir).filter((name) => name.endsWith('.onnx') || name.includes('.part'))).toEqual([])
  })
})
