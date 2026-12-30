// Speech to text, through OGAI-E's one call, whichever model the person picked. OGAI-E reads the file, skips silence,
// cuts long recordings, picks the chip and runs the model. This says which model, which words to expect, and what to
// tell the person when it goes wrong.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { OgaiError, type Ogai, type RunRequest } from '@ogai/sdk'
import { HINDI_SCRIPT_RECOVERY_MESSAGE } from '../../shared/transcription-recovery'
import { recordAIRequest } from '../ai-request-log'
import { getBackendPreference } from '../backend-preferences'
import { filesMB } from '../model-footprint'
import { resolveModelAsset } from '../model-paths'
import { chipName, ogai, ogaiRunning } from '../ogai'
import { ogaiEngineDir } from '../runtime-env'
import { getResidencyMode } from '../runtime-residency'
import { catalogSpeechModel, parakeetInstalled } from './catalog-speech-model'
import {
  NoTranscriptionModelError,
  type TranscribeOptions,
  type Transcript,
  type TranscriptionService
} from './types'
import { resolveWhisperModel, whisperModel, whisperModelFiles } from './whisper-model'

/** A downloaded model, and what OGAI-E is told about it. */
interface SpeechModel {
  /** What the request log calls it. */
  name: string
  recipe: 'whispercpp' | 'llamacpp' | 'onnxruntime'
  /** Its files. `main` is the model itself. */
  files: { main: string } & Record<string, string>
}

interface SpeechEngine {
  source: string
  ready(): boolean
  model(asked?: string): SpeechModel | null
  missing(): Error
  /** Whose chip choice in Settings it follows. */
  chip?: 'stt' | 'llm'
  /** What it needs in memory beside the model's files, for one that stays there between recordings. */
  workingMB?: number
  /** It stays ready between recordings even when the person frees models after use: it is slow to start. */
  staysReady?: boolean
}

/** How long an unused model stays in memory. */
const IDLE_MS = 5 * 60_000

/** The models in memory, by the name OGAI-E lists them under, with their size. */
const loaded = new Map<string, number>()
/** The names each OGAI-E already knows. */
const listed = new WeakMap<Ogai, Set<string>>()
let idle: NodeJS.Timeout | undefined
let running = 0
/** Models on their way out. The next transcription waits, or its own model would go with them. */
let freeing: Promise<void> = Promise.resolve()

/** One name for each file, so two folders with the same model in them stay apart. */
function listedName(file: string): string {
  const place = createHash('sha256').update(file).digest('hex').slice(0, 8)
  return `${path.basename(file, path.extname(file))}-${place}`
}

async function list(ai: Ogai, { recipe, files }: SpeechModel): Promise<string> {
  const name = listedName(files.main)
  const known = listed.get(ai) ?? new Set()
  listed.set(ai, known)
  if (!known.has(name)) {
    await ai.pull(name, { recipe, labels: ['transcription'], checkpoints: files })
    known.add(name)
  }
  return name
}

/** Frees the models. Nothing is started for it: with OGAI-E down there is nothing to free. */
export function freeTranscription(): Promise<void> {
  clearTimeout(idle)
  const names = [...loaded.keys()]
  loaded.clear()
  if (!names.length || !ogaiRunning()) return freeing
  const gone = ogai().then((ai) => Promise.all(names.map((name) => ai.unload(name))))
  freeing = Promise.allSettled([freeing, gone]).then(() => undefined)
  return freeing
}

export const transcriptionMB = (): number => [...loaded.values()].reduce((sum, mb) => sum + mb, 0)

/** Models stay ready for the next recording for a while, or go at once when the person chose that. */
function restAfterUse({ staysReady }: SpeechEngine): void {
  if (running || !loaded.size) return
  if (!staysReady && getResidencyMode('stt') === 'on-demand') void freeTranscription()
  else idle = setTimeout(() => void freeTranscription(), IDLE_MS).unref()
}

/** The chip the person picked. One that can't hold the model gives way to the next. */
function chosenChip(modality: 'stt' | 'llm'): Pick<RunRequest<'stt'>, 'device' | 'provider'> {
  const chosen = getBackendPreference(modality)
  return chosen === 'auto'
    ? {}
    : { device: chosen as RunRequest['device'], provider: { allow_fallbacks: true } }
}

async function transcribe(
  input: { path: string },
  opts: TranscribeOptions,
  engine: SpeechEngine,
  use: SpeechModel
): Promise<Transcript & { device: string }> {
  await freeing
  const ai = await ogai()
  const model = await list(ai, use)
  // Small models can write Hindi in another script. OGAI-E then asks a bigger one, if it knows of one.
  if (use.recipe === 'whispercpp' && opts.language === 'hi')
    for (const name of whisperModelFiles()) {
      const other = resolveModelAsset(name)
      if (other) await list(ai, whisperFile(other))
    }
  const eachMB = filesMB(Object.values(use.files)) + (engine.workingMB ?? 0)
  if (engine.workingMB !== undefined && !loaded.has(model)) loaded.set(model, eachMB)
  const reply = await ai.transcribe(await fs.openAsBlob(input.path), {
    model,
    ...(engine.chip ? chosenChip(engine.chip) : {}),
    filename: path.basename(input.path),
    language: opts.language,
    prompt: opts.prompt,
    timestamps: true,
    skip_silence: opts.suppressNonSpeech !== false,
    signal: opts.signal,
    // An hour on a slow processor says nothing until it is done. The caller's own signal ends it.
    timeoutMs: 0
  })
  // Recordings heard at once may have brought in a second copy of the model, which takes as much memory again.
  if (running > 1) {
    const here = await ai.loaded().catch(() => [])
    const copies = here.find((one) => one.model === model)?.copies ?? 1
    if (loaded.has(model)) loaded.set(model, eachMB * copies)
  }
  const segments = reply.segments ?? []
  const pinned = opts.language && opts.language !== 'auto' ? opts.language : undefined
  // Whisper hears phrases, and a meeting's transcript is read a phrase to a line. The others hear half a minute at once.
  const lines = use.recipe === 'whispercpp' && segments.map(({ text }) => text).join('\n')
  return {
    ...(opts.timestamps ? { text: reply.text, segments } : { text: lines || reply.text }),
    language: pinned ?? (use.recipe === 'llamacpp' ? reply.language : undefined),
    device: chipName(reply.ran_on.device)
  }
}

function serviceOn(engine: SpeechEngine): TranscriptionService {
  return {
    isAvailable: () => ogaiEngineDir() !== null && engine.ready(),

    transcribe: (input, opts = {}) =>
      recordAIRequest(
        {
          modality: 'stt',
          source: engine.source,
          request: { ...input, ...opts },
          signal: opts.signal
        },
        async (log) => {
          await log.inputFile(input.path)
          opts.signal?.throwIfAborted()
          const model = engine.model(opts.model)
          log.update({ model: model?.name, backend: 'Unknown' })
          if (!model) throw engine.missing()
          running++
          clearTimeout(idle)
          try {
            const { device, ...transcript } = await transcribe(input, opts, engine, model)
            log.update({ backend: device, metrics: { engine: 'ogai-e' } })
            return transcript
          } catch (error) {
            if (error instanceof OgaiError && error.body?.error?.type === 'wrong_script')
              throw new Error(HINDI_SCRIPT_RECOVERY_MESSAGE, { cause: error })
            throw error
          } finally {
            running--
            restAfterUse(engine)
          }
        }
      )
  }
}

const whisperFile = (file: string): SpeechModel => ({
  name: file,
  recipe: 'whispercpp',
  files: { main: file }
})

export const whisperTranscription = serviceOn({
  source: 'Whisper transcription',
  ready: () => whisperModel() !== null,
  model: (asked) => {
    const file = resolveWhisperModel(asked)
    return file ? whisperFile(file) : null
  },
  missing: () => new NoTranscriptionModelError(),
  chip: 'stt',
  workingMB: 200
})

const qwenModel = (): SpeechModel | null => {
  const found = catalogSpeechModel('qwen3-asr')
  return found && { ...found, recipe: 'llamacpp' }
}
export const qwen3AsrTranscription = serviceOn({
  source: 'Qwen3-ASR transcription',
  ready: () => qwenModel() !== null,
  model: qwenModel,
  missing: () => new Error('No Qwen3-ASR model is installed.'),
  chip: 'llm',
  workingMB: 512,
  staysReady: true
})

const parakeetModel = (): SpeechModel | null => {
  const found = catalogSpeechModel('parakeet')
  return found && { ...found, recipe: 'onnxruntime' }
}
/** Its program ends with each recording, so nothing of it stays in memory. */
export const parakeetTranscription = serviceOn({
  source: 'Parakeet transcription',
  ready: () => parakeetInstalled() && parakeetModel() !== null,
  model: parakeetModel,
  missing: () => new Error('No Parakeet model found.')
})
