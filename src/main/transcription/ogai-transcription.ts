// Speech to text, through OGAI-E's one call, whichever model the person picked. OGAI-E reads the file, skips silence,
// cuts long recordings, picks the chip and runs the model. This says which model, which words to expect, and what to
// tell the person when it goes wrong.
import fs from 'node:fs'
import path from 'node:path'
import { OgaiError, type RunRequest } from '@ogai/sdk'
import { HINDI_SCRIPT_RECOVERY_MESSAGE } from '../../shared/transcription-recovery'
import { recordAIRequest } from '../ai-request-log'
import { getBackendPreference } from '../backend-preferences'
import { filesMB } from '../model-footprint'
import { resolveModelAsset } from '../model-paths'
import { chipName } from '../ogai'
import { OgaiModels, type ModelFiles } from '../ogai-models'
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
  files: ModelFiles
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

const models = new OgaiModels()
const labels = ['transcription']

export const freeTranscription = (): Promise<void> => models.free()
export const transcriptionMB = (): number => models.mb

/** Models stay ready for the next recording for a while, or go at once when the person chose that. */
const restAfterUse = ({ staysReady }: SpeechEngine): 'free' | 'wait' =>
  !staysReady && getResidencyMode('stt') === 'on-demand' ? 'free' : 'wait'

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
  const ai = await models.client()
  const { recipe } = use
  const model = await models.list(ai, use.files, { recipe, labels })
  // Small models can write Hindi in another script. OGAI-E then asks a bigger one, if it knows of one.
  if (use.recipe === 'whispercpp' && opts.language === 'hi')
    for (const name of whisperModelFiles()) {
      const other = resolveModelAsset(name)
      if (other) await models.list(ai, { main: other }, { recipe, labels })
    }
  const eachMB = filesMB(Object.values(use.files)) + (engine.workingMB ?? 0)
  if (engine.workingMB !== undefined && !models.loaded.has(model)) models.loaded.set(model, eachMB)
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
  if (models.running > 1) {
    const here = await ai.loaded().catch(() => [])
    const copies = here.find((one) => one.model === model)?.copies ?? 1
    if (models.loaded.has(model)) models.loaded.set(model, eachMB * copies)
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
          try {
            const { device, ...transcript } = await models.use(
              () => transcribe(input, opts, engine, model),
              () => restAfterUse(engine)
            )
            log.update({ backend: device, metrics: { engine: 'ogai-e' } })
            return transcript
          } catch (error) {
            if (error instanceof OgaiError && error.body?.error?.type === 'wrong_script')
              throw new Error(HINDI_SCRIPT_RECOVERY_MESSAGE, { cause: error })
            throw error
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
