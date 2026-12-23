// Piper voices inside the voice helper (tts-onnx-worker): the languages Kokoro does not speak. A voice is
// one ONNX file and its config from rhasspy/piper-voices, downloaded once and checked against the
// repository's md5; eSpeak NG phonemes in, 16-bit-ready float samples out, offline on every OS.

import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { PIPER_VOICE_REPOSITORY, piperVoice, type PiperVoice } from '@offgrid/speech'
import type { InferenceSession } from 'onnxruntime-node'
import { espeakPiperPhonemes } from './tts-espeak'
import { piperPhonemeIds } from './tts-logic'

interface PiperConfig {
  audio: { sample_rate: number }
  espeak: { voice: string }
  inference?: { noise_scale?: number; length_scale?: number; noise_w?: number }
  phoneme_id_map: Record<string, number[]>
  num_speakers?: number
}

export interface PiperDirectories {
  /** Where a voice is downloaded to. */
  readonly modelsDir: string
  /** Every models folder a complete voice may already sit in. */
  readonly readDirectories: readonly string[]
}

export type PiperProgress = (downloadedBytes: number, totalBytes: number) => void

const voicePath = (root: string, voice: PiperVoice, suffix = ''): string =>
  path.join(root, 'piper', `${path.basename(voice.file)}${suffix}`)

async function download(
  url: string,
  target: string,
  onChunk?: (bytes: number) => void
): Promise<string> {
  const response = await fetch(url)
  if (!response.ok || !response.body) throw new Error(`Voice download failed (${response.status}).`)
  // The voice repository publishes md5 checksums; this checks a public file arrived whole, nothing secret.
  const md5 = createHash('md5') // NOSONAR: integrity check against the upstream md5, not security.
  const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
  body.on('data', (chunk: Buffer) => {
    md5.update(chunk)
    onChunk?.(chunk.length)
  })
  await pipeline(body, createWriteStream(target))
  return md5.digest('hex')
}

/** A complete copy of the voice's model and config in any models folder. */
function voiceOnDisk(voice: PiperVoice, dirs: PiperDirectories): string | undefined {
  return [dirs.modelsDir, ...dirs.readDirectories]
    .map((root) => voicePath(root, voice))
    .find((model) => existsSync(model) && existsSync(`${model}.json`))
}

/** Whether the Piper voice `id` can speak now, without a download. */
export function piperVoiceOnDisk(id: string, dirs: PiperDirectories): boolean {
  const voice = piperVoice(id)
  return voice ? voiceOnDisk(voice, dirs) !== undefined : false
}

/** The voice's model and config on disk: a complete copy in any models folder, else downloaded into
 *  `modelsDir` and checked against the repository's md5 before it is kept. */
async function voiceFiles(
  voice: PiperVoice,
  dirs: PiperDirectories,
  onProgress?: PiperProgress
): Promise<{ model: string; config: string }> {
  const found = voiceOnDisk(voice, dirs)
  if (found) return { model: found, config: `${found}.json` }
  const model = voicePath(dirs.modelsDir, voice)
  await mkdir(path.dirname(model), { recursive: true })
  const url = `${PIPER_VOICE_REPOSITORY}${voice.file.split('/').map(encodeURIComponent).join('/')}`
  const configResponse = await fetch(`${url}.json`)
  if (!configResponse.ok) throw new Error(`Voice download failed (${configResponse.status}).`)
  const config = await configResponse.text()
  let downloaded = 0
  onProgress?.(0, voice.bytes)
  // Each download writes its own file: two preparations of one voice must not truncate each other.
  const partial = `${model}.${randomUUID()}.part`
  try {
    const md5 = await download(url, partial, (bytes) => {
      downloaded += bytes
      onProgress?.(downloaded, voice.bytes)
    })
    if (md5 !== voice.md5) throw new Error('The voice download was damaged. Try again.')
    await writeFile(`${model}.json`, config)
    await rename(partial, model)
  } finally {
    await rm(partial, { force: true })
  }
  return { model, config: `${model}.json` }
}

let loaded: { id: string; session: InferenceSession; config: PiperConfig } | null = null

async function load(
  id: string,
  dirs: PiperDirectories,
  onProgress?: PiperProgress
): Promise<{ session: InferenceSession; config: PiperConfig }> {
  if (loaded?.id === id) return loaded
  const voice = piperVoice(id)
  if (!voice) throw new Error(`Unknown voice: ${id}`)
  const files = await voiceFiles(voice, dirs, onProgress)
  const config = JSON.parse(await readFile(files.config, 'utf8')) as PiperConfig
  const { InferenceSession } = await import('onnxruntime-node')
  const session = await InferenceSession.create(files.model)
  // One Piper voice stays in memory: a person speaks with one voice at a time.
  await releaseLoaded()
  loaded = { id, session, config }
  return loaded
}

// Preparing, speaking and releasing take turns, so loading voice B never disposes the session
// voice A is still speaking with.
let turn: Promise<unknown> = Promise.resolve()
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = turn.then(work, work)
  turn = run.catch(() => {})
  return run
}

/** Download (once) and load a Piper voice, ready to speak. */
export async function preparePiper(
  id: string,
  dirs: PiperDirectories,
  onProgress?: PiperProgress
): Promise<void> {
  await inTurn(() => load(id, dirs, onProgress))
}

/** `text` spoken by the Piper voice `id`, as float samples at the voice's sample rate. */
export async function synthesizePiper(
  id: string,
  text: string,
  speed: number,
  dirs: PiperDirectories,
  onProgress?: PiperProgress
): Promise<{ samples: Float32Array; sampleRate: number }> {
  return inTurn(() => synthesize(id, text, speed, dirs, onProgress))
}

async function synthesize(
  id: string,
  text: string,
  speed: number,
  dirs: PiperDirectories,
  onProgress?: PiperProgress
): Promise<{ samples: Float32Array; sampleRate: number }> {
  const { session, config } = await load(id, dirs, onProgress)
  const ids = piperPhonemeIds(
    await espeakPiperPhonemes(text, config.espeak.voice),
    config.phoneme_id_map
  )
  const { Tensor } = await import('onnxruntime-node')
  const inference = config.inference ?? {}
  const feeds: Record<string, InstanceType<typeof Tensor>> = {
    input: new Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new Tensor('int64', BigInt64Array.of(BigInt(ids.length)), [1]),
    scales: new Tensor(
      'float32',
      Float32Array.of(
        inference.noise_scale ?? 0.667,
        (inference.length_scale ?? 1) / (speed || 1),
        inference.noise_w ?? 0.8
      ),
      [3]
    )
  }
  if ((config.num_speakers ?? 1) > 1) feeds.sid = new Tensor('int64', BigInt64Array.of(0n), [1])
  const output = await session.run(feeds)
  const audio = output.output ?? Object.values(output)[0]
  if (!audio) throw new Error('The voice returned no audio.')
  return { samples: audio.data as Float32Array, sampleRate: config.audio.sample_rate }
}

/** Let the loaded Piper voice go (the helper is closing, or another voice takes its place). */
export function releasePiper(): Promise<void> {
  return inTurn(releaseLoaded)
}

async function releaseLoaded(): Promise<void> {
  const previous = loaded
  loaded = null
  await previous?.session.release().catch(() => {})
}
