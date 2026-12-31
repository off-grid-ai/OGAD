// The files of the voices this computer speaks with: where they are, and fetching them on first use. OGAI-E runs them.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { PIPER_VOICE_REPOSITORY, piperVoice } from '@offgrid/speech'
import type { OnnxDevice } from '@offgrid/models'
import { onnxLadder } from '../backend-facts'
import {
  bundledVoices,
  downloadedVoices,
  executorchFiles,
  voiceCaches
} from '../executorch-voice-folders'
import { modelReadDirectories, resolveTransformersPackage } from '../model-paths'
import type { ModelFiles } from '../ogai-models'
import { modelsDir, requireModelStorage } from '../runtime-env'

export interface VoiceDownload {
  voiceId: string
  downloadedBytes: number
  totalBytes: number | null
  percentage: number | null
  currentAsset: string
}
type OnProgress = (progress: VoiceDownload) => void

/** Which engine speaks a voice. `kokoro` is one download for all of its voices. */
export type VoiceKind = 'kokoro' | 'piper' | 'executorch'

interface VoiceFile {
  name: string
  url: string
  to: string
  /** What a whole download adds up to, where its publisher says. */
  md5?: string
}

/** Kokoro's ONNX package on Hugging Face. */
const KOKORO = 'onnx-community/Kokoro-82M-v1.0-ONNX'
const KOKORO_SETTINGS = ['config.json', 'tokenizer.json', 'tokenizer_config.json']
const [FULL, HALF, SMALL] = ['model.onnx', 'model_fp16.onnx', 'model_quantized.onnx']

/** Chips that could not speak Kokoro since it was last freed, and why. */
const failedChips = new Map<OnnxDevice, string>()

/** The chip that speaks Kokoro now. Each chip has weights of its own, so the next one is a step by itself. */
export const kokoroChip = (): OnnxDevice =>
  onnxLadder('tts').find((chip) => !failedChips.has(chip)) ?? 'cpu'

/** This chip could not speak, so the next one does. False when there is no other. */
export function leaveChip(chip: OnnxDevice, why: string): boolean {
  if (chip === 'cpu') return false
  failedChips.set(chip, why)
  return true
}

export const tryChipsAgain = (): void => failedChips.clear()

/** Why the chips before this one could not speak, or undefined when nothing went wrong. */
export const whyChipsLeft = (): string | undefined =>
  [...failedChips.values()].join('; ') || undefined

/** Kokoro's weights for the chip that speaks now, best first. The half-size ones are DirectML's alone: on other chips
 *  some sentences come back silent. */
function kokoroWeights(): string[] {
  const chip = kokoroChip()
  if (chip === 'cpu') return [SMALL, FULL]
  return chip === 'dml' ? [HALF, FULL, SMALL] : [FULL, SMALL]
}

function kokoroFiles(): ModelFiles | undefined {
  for (const weights of kokoroWeights()) {
    const folder = resolveTransformersPackage(KOKORO, weights)
    if (folder) return { main: path.join(folder, 'onnx', weights) }
  }
  return undefined
}

const piperPath = (root: string, file: string): string =>
  path.join(root, 'piper', path.basename(file))

function piperFiles(id: string): ModelFiles | undefined {
  const voice = piperVoice(id)
  const main = [modelsDir(), ...modelReadDirectories()]
    .map((root) => voice && piperPath(root, voice.file))
    .find((file) => file && fs.existsSync(file) && fs.existsSync(`${file}.json`))
  return main ? { main } : undefined
}

type CacheIndex = Record<string, { url: string; bytes: number }>

function readIndex(folder: string): CacheIndex {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder, 'index.json'), 'utf8')) as CacheIndex
  } catch {
    return {}
  }
}

/** The files of this voice that are not whole in any of these folders. */
function missingFrom(folders: string[], id: string): ReturnType<typeof executorchFiles> {
  const indexes = folders.map((folder) => ({ folder, index: readIndex(folder) }))
  return executorchFiles(id).filter(
    ({ name, url }) =>
      !indexes.some(({ folder, index }) => {
        const bytes = index[name]?.url === url ? index[name].bytes : 0
        const file = path.join(folder, name)
        return bytes > 0 && fs.existsSync(file) && fs.statSync(file).size === bytes
      })
  )
}

/** One folder with the whole voice in it, or the downloaded and the bundled one with a part each. */
function executorchFolders(id: string): ModelFiles | undefined {
  const whole = voiceCaches().find((folder) => !missingFrom([folder], id).length)
  if (whole) return { main: whole }
  const [main, bundled] = [downloadedVoices(), bundledVoices()]
  return bundled && !missingFrom([main, bundled], id).length ? { main, bundled } : undefined
}

/** The voice's files, when all of them are on this computer. */
export function voiceFiles(kind: VoiceKind, id: string): ModelFiles | undefined {
  if (kind === 'kokoro') return kokoroFiles()
  return kind === 'piper' ? piperFiles(id) : executorchFolders(id)
}

function filesToFetch(kind: VoiceKind, id: string): VoiceFile[] {
  if (kind === 'executorch') {
    const bundled = bundledVoices()
    return missingFrom([downloadedVoices(), ...(bundled ? [bundled] : [])], id).map((file) => ({
      ...file,
      to: path.join(downloadedVoices(), file.name)
    }))
  }
  if (kind === 'kokoro')
    return [...KOKORO_SETTINGS, `onnx/${kokoroWeights()[0]}`]
      .map((name) => ({
        name,
        url: `https://huggingface.co/${KOKORO}/resolve/main/${name}`,
        to: path.join(modelsDir(), '.cache', KOKORO, name)
      }))
      .filter(({ to }) => !fs.existsSync(to))
  const voice = piperVoice(id)
  if (!voice) throw new Error(`Unknown voice: ${id}`)
  const url = `${PIPER_VOICE_REPOSITORY}${voice.file.split('/').map(encodeURIComponent).join('/')}`
  const to = piperPath(modelsDir(), voice.file)
  return [
    { name: `${path.basename(to)}.json`, url: `${url}.json`, to: `${to}.json` },
    { name: path.basename(to), url, to, md5: voice.md5 }
  ]
}

/** Fetches the files, each whole or not at all. Returns the size of each. */
async function fetchFiles(
  files: VoiceFile[],
  report: (done: number, total: number | null, name: string) => void
): Promise<number[]> {
  const replies = await Promise.all(
    files.map(async (file) => {
      const reply = await fetch(file.url)
      if (!reply.ok || !reply.body) throw new Error(`Voice download failed (${reply.status}).`)
      // A compressed reply gives the size it travels at, not the file's.
      const packed = reply.headers.get('content-encoding')
      return {
        file,
        body: reply.body,
        bytes: packed ? 0 : Number(reply.headers.get('content-length')) || 0
      }
    })
  )
  const total = replies.every(({ bytes }) => bytes)
    ? replies.reduce((sum, { bytes }) => sum + bytes, 0)
    : null
  let done = 0
  return Promise.all(
    replies.map(async ({ file, body, bytes }) => {
      const partial = `${file.to}.${randomUUID()}.part`
      // The repository publishes md5 checksums. This checks a public file arrived whole, nothing secret.
      const md5 = createHash('md5') // NOSONAR: integrity check against the upstream md5, not security.
      let received = 0
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, next) {
          md5.update(chunk)
          received += chunk.length
          done += chunk.length
          report(done, total, file.name)
          next(null, chunk)
        }
      })
      await fs.promises.mkdir(path.dirname(file.to), { recursive: true })
      try {
        const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])
        await pipeline(source, counter, fs.createWriteStream(partial))
        const whole = received > 0 && (!bytes || received === bytes)
        if (!whole || (file.md5 && md5.digest('hex') !== file.md5))
          throw new Error('The voice download was damaged. Try again.')
        await fs.promises.rename(partial, file.to)
        return received
      } finally {
        await fs.promises.rm(partial, { force: true })
      }
    })
  )
}

/** Downloads that are running. Everyone who asks for the same voice follows the one there is. */
const downloads = new Map<string, { done: Promise<void>; follow: Set<OnProgress> }>()

const downloadKey = (kind: VoiceKind, id: string): string => (kind === 'kokoro' ? kind : id)

async function fetchVoice(kind: VoiceKind, id: string, follow: Set<OnProgress>): Promise<void> {
  requireModelStorage()
  const files = filesToFetch(kind, id)
  let told = -1
  const sizes = await fetchFiles(files, (downloadedBytes, totalBytes, currentAsset) => {
    const percentage = totalBytes && Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100))
    if (percentage === told) return
    told = percentage ?? told
    for (const tell of follow)
      tell({ voiceId: id, downloadedBytes, totalBytes, percentage, currentAsset })
  })
  if (kind !== 'executorch') return
  const folder = downloadedVoices()
  const index = readIndex(folder)
  files.forEach(({ name, url }, i) => (index[name] = { url, bytes: sizes[i]! }))
  const text = `${JSON.stringify(index, null, 2)}\n`
  await fs.promises.writeFile(path.join(folder, 'index.json'), text)
}

/** The voice's files, downloaded first when they are not here. */
export async function ensureVoiceFiles(
  kind: VoiceKind,
  id: string,
  onProgress?: OnProgress
): Promise<ModelFiles> {
  const here = voiceFiles(kind, id)
  if (here) return here
  const key = downloadKey(kind, id)
  let download = downloads.get(key)
  if (!download) {
    const follow = new Set<OnProgress>()
    const done = fetchVoice(kind, id, follow).finally(() => downloads.delete(key))
    download = { done, follow }
    downloads.set(key, download)
  }
  if (onProgress) download.follow.add(onProgress)
  await download.done
  const files = voiceFiles(kind, id)
  if (!files) throw new Error('The voice download was damaged. Try again.')
  return files
}
