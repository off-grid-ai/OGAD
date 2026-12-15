/**
 * Preparing a Piper voice reports the Piper failure itself, not a misleading "unsupported voice"
 * from a runtime that cannot play Piper anyway. Hugging Face is a local host (the network
 * boundary); the voice preparation path is the product's own.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { PIPER_VOICE_REPOSITORY, piperVoice } from '@offgrid/speech'
import { startFakeDownloadHost, type FakeDownloadHost } from './harness/fake-download-host'
import { configureRuntime } from '../runtime-env'
import { prepareVoiceAssets } from '../tts'

const VOICE_ID = 'piper:de_DE-thorsten-medium'
const voice = piperVoice(VOICE_ID)!
const repository = new URL(PIPER_VOICE_REPOSITORY)
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'og-piper-prepare-'))
let host: FakeDownloadHost

beforeAll(async () => {
  fs.mkdirSync(path.join(profile, 'models'))
  configureRuntime({ dataDir: profile, modelsDir: path.join(profile, 'models') })
  host = await startFakeDownloadHost({
    // Bytes whose md5 is not the repository's: a damaged transfer.
    [`${repository.pathname}${voice.file}`]: { bytes: Buffer.alloc(32 * 1024, 3) },
    [`${repository.pathname}${voice.file}.json`]: { bytes: Buffer.from('{"audio":{"sample_rate":22050}}') }
  })
  vi.stubGlobal('fetch', host.fetchFor(repository.origin))
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await host.close()
  fs.rmSync(profile, { recursive: true, force: true })
})

it('a Piper voice that cannot be prepared says why, not that the voice is unsupported', async () => {
  const failure = await prepareVoiceAssets(VOICE_ID).then(() => null, (error: Error) => error)
  // The Piper path's own reason: a damaged download, or this build's missing speech worker.
  expect(failure?.message).toMatch(/voice download was damaged|speech worker is not built/)
  expect(failure?.message).not.toMatch(/Unsupported voice/)
})
