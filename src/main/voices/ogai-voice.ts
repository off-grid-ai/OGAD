// A voice reading text aloud, through OGAI-E's one call. OGAI-E turns the words into sounds, cuts a long text into
// passes, picks the chip and runs the model. This says which files are the voice's, and fetches them on first use.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { apiFirst } from '@offgrid/models'
import type { EngineDevice, RunRequest } from '@ogai/sdk'
import { extraEngines, readEngineFolder, type EngineFolder } from 'ogai-e'
import { getBackendPreference } from '../backend-preferences'
import { chipName } from '../ogai'
import { OgaiModels } from '../ogai-models'
import { beginRuntimeBackend, providerLabel } from '../runtime-backends'
import { ogaiEngineDir } from '../runtime-env'
import { getResidencyMode } from '../runtime-residency'
import { ensureVoiceFiles, voiceFiles, type VoiceDownload, type VoiceKind } from './voice-files'

/** What can speak a voice: its own files, or the Kokoro some engine packs carry. */
export type Speaker = VoiceKind | 'packed'

/** What a loaded voice takes in memory. */
export const VOICE_MB = 330
const PACKED_KOKORO = 'kokoro-82m'

let shown: ReturnType<typeof beginRuntimeBackend> | null = null
const models = new OgaiModels(() => {
  shown?.stop()
  shown = null
})

export const freeVoices = (): Promise<void> => models.free()
export const voicesMB = (): number => models.mb

function engines(): EngineFolder | undefined {
  const dir = ogaiEngineDir()
  try {
    return dir ? readEngineFolder(dir) : undefined
  } catch {
    return undefined
  }
}

/** Whether these engines can speak the languages only ExecuTorch has a voice for. */
export function executorchInstalled(): boolean {
  const folder = engines()
  return folder !== undefined && 'executorch' in extraEngines(folder)
}

/** Whether the engine pack's own Kokoro goes first: it needs no download, and leads on the chips it was measured on. */
export function packedKokoroLeads(): boolean {
  const folder = engines()
  const files = folder?.models.find(({ id }) => id === PACKED_KOKORO)?.files
  if (!folder || !files?.every((file) => existsSync(path.join(folder.dir, 'models', file))))
    return false
  if (!voiceFiles('kokoro', '')) return true
  const chosen = getBackendPreference('tts')
  const chip = folder.backend as EngineDevice
  return apiFirst('tts', chip) && (chosen === 'auto' || chosen === chip)
}

/** The chip the person picked goes first. One that can't hold the voice gives way to the next. */
function chosenChip(speaker: Speaker): Pick<RunRequest<'tts'>, 'provider'> {
  // Piper has always spoken on the processor, whatever chip is picked for voices.
  if (speaker === 'piper') return { provider: { prefer_devices: ['cpu'] } }
  const chosen = getBackendPreference('tts')
  if (chosen === 'auto' || speaker === 'executorch') return {}
  // On a Mac this setting has always meant Core ML for these voices, which is the Neural Engine to OGAI-E.
  const chip = chosen === 'metal' && speaker !== 'packed' ? 'ane' : chosen
  return { provider: { prefer_devices: [chip as EngineDevice] } }
}

export interface Speech {
  audio: Uint8Array
  device: string
  engine: string
}

interface SpeechRequest {
  text: string
  voice: string
  onProgress?: (progress: VoiceDownload) => void
  /** Each pass as soon as it is spoken, the first sentence first. */
  onPart?: (audio: Uint8Array, part: { index: number; count: number }) => void
  signal?: AbortSignal
}

export async function speak(speaker: Speaker, request: SpeechRequest): Promise<Speech> {
  const { text, voice, onProgress, onPart, signal } = request
  const files =
    speaker === 'packed' ? undefined : await ensureVoiceFiles(speaker, voice, onProgress)
  signal?.throwIfAborted()
  return models.use(
    async () => {
      const ai = await models.client()
      const recipe = speaker === 'executorch' ? 'executorch' : 'onnxruntime'
      const model = files
        ? await models.list(ai, files, { recipe, labels: ['tts'] })
        : PACKED_KOKORO
      const status = (shown ??= beginRuntimeBackend(
        'speech',
        speaker === 'piper' ? 'Piper' : 'Kokoro'
      ))
      models.loaded.set(model, VOICE_MB)
      try {
        const { audio, ran_on: ran } = await ai.speak(text, {
          model,
          // A Piper model is one voice.
          ...(speaker === 'piper' ? {} : { voice }),
          ...chosenChip(speaker),
          onPart,
          signal,
          // A long text on a slow processor takes minutes. The caller's own signal ends it.
          timeoutMs: 0
        })
        status.ready(
          providerLabel(chipName(ran.device)),
          undefined,
          ran.fallback_from[0]?.reason ?? undefined
        )
        status.recordRequest()
        return { audio, device: ran.device, engine: ran.runtime }
      } catch (error) {
        if (!signal?.aborted) {
          status.fail(error)
          if (shown === status) shown = null
        }
        throw error
      }
    },
    () => (getResidencyMode('tts') === 'on-demand' ? 'wait' : 'keep')
  )
}
