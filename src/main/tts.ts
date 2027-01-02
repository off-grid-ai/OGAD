// Reading text aloud on this computer, or with the remote voice a person chose. Local voices speak through OGAI-E's one
// call (voices/ogai-voice.ts). This says which voices there are, which one reads a text, and what to try next.
import {
  KOKORO_VOICE_CATALOG,
  kokoroVoiceLabel,
  PIPER_VOICE_CATALOG,
  piperVoice,
  speechLanguageLabel,
  spokenText,
  voiceForReply,
  type RuntimeSpeechVoice
} from '@offgrid/speech'
import { randomUUID } from 'node:crypto'
import { getActiveModal } from './active-models'
import { recordAIRequest } from './ai-request-log'
import { writeDiagnosticLog } from './diagnostics-log'
import { modalityQueue, SPEECH_JOB } from './modality-queue/queue'
import { withStorageDownload } from './model-storage-guard'
import { listRemoteVoices, synthesizeRemoteVoice } from './remote-media-runtime'
import type { ManagedRuntime } from './runtime-manager'
import { chooseVoice, DEFAULT_VOICE, onnxSpeaksLanguage } from './tts-logic'
import { getActiveRemoteVisionServerForModality } from './vision/remote-vision-server'
import {
  executorchInstalled,
  freeVoices,
  packedKokoroLeads,
  speak,
  VOICE_MB,
  voicesMB,
  type Speaker,
  type Speech
} from './voices/ogai-voice'
import { ensureVoiceFiles, voiceFiles, type VoiceDownload } from './voices/voice-files'

const SUPPORTED_VOICES = new Set(
  [...KOKORO_VOICE_CATALOG, ...PIPER_VOICE_CATALOG].map(({ id }) => id)
)
/** Kokoro's voices that need nothing but Kokoro: English, French, Spanish, Italian, Portuguese and Hindi. */
const KOKORO_VOICES = new Set(
  KOKORO_VOICE_CATALOG.filter(({ language }) => language && onnxSpeaksLanguage(language)).map(
    ({ id }) => id
  )
)

/** Why the first request is spoken by the processor voice: a reported fallback, never a silent one. */
const VOICE_DOWNLOADING =
  'downloading: the voice for this chip is not on disk yet, so the processor voice spoke this request'
const NO_VOICE_RUNTIME = 'This voice needs the local voice runtime, which is not in this build.'

/** Who can speak this voice here, the best first. */
function speakersOf(voice: string): Speaker[] {
  if (piperVoice(voice)) return ['piper']
  const executorch: Speaker[] = executorchInstalled() ? ['executorch'] : []
  if (!KOKORO_VOICES.has(voice)) return executorch
  return [...(packedKokoroLeads() ? (['packed'] as const) : []), 'kokoro', ...executorch]
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

let busy = false

export const ttsRuntime: ManagedRuntime = {
  modality: 'tts',
  footprintMB: voicesMB,
  expectedMB: () => VOICE_MB,
  evict: freeVoices,
  release: freeVoices
}

interface ListVoicesOptions {
  /** This machine's own voices, even when a remote voice is chosen (as synthesize's `local`). */
  readonly local?: boolean
}

/** Runtime-owned catalogue. Listing it never downloads model assets. */
export async function listVoiceCatalog(
  onProgress?: (progress: number) => void,
  options: ListVoicesOptions = {}
): Promise<RuntimeSpeechVoice[]> {
  const remote = options.local ? null : getActiveRemoteVisionServerForModality('voice')
  // Every remote provider owns its speakers; the remote model, not this machine, decides them.
  if (remote) return listRemoteVoices(remote)
  // Without ExecuTorch, offering the voices only it speaks leads to a download that cannot play.
  const executorch = executorchInstalled()
  const voices = KOKORO_VOICE_CATALOG.filter(({ id }) => executorch || KOKORO_VOICES.has(id)).map(
    ({ id, language = '' }) => ({
      id,
      label: kokoroVoiceLabel(id),
      language,
      languageLabel: speechLanguageLabel(language)
    })
  )
  // A language a Kokoro voice already speaks here keeps Kokoro; Piper adds the others.
  const spoken = new Set(voices.map(({ language }) => language.toLowerCase()))
  const piper = PIPER_VOICE_CATALOG.filter(
    ({ language }) => !spoken.has(language.toLowerCase())
  ).map(({ id, label, language, languageLabel }) => ({
    id,
    label,
    language,
    languageLabel: speechLanguageLabel(language, languageLabel)
  }))
  onProgress?.(100)
  return [...voices, ...piper]
}

/** A voice that speaks a reply's language but is not downloaded yet: offered, never fetched unasked. */
export interface VoiceOffer {
  readonly id: string
  readonly label: string
  readonly languageLabel: string
  readonly bytes: number
}

/**
 * The local voice for a reply: one that speaks the reply's language, the person's pick (else the app
 * language's voice) when it does. A voice that would need a download is not fetched unasked (Mac,
 * 9 Dec 2026): the reply keeps the usual voice and the missing one comes back as `offer`.
 */
export async function replyVoice(
  text: string,
  picked: string | undefined,
  appLanguage: string
): Promise<{ voice?: string; offer?: VoiceOffer }> {
  const voices = await listVoiceCatalog(undefined, { local: true })
  const voice = voiceForReply(voices, text, picked, appLanguage)
  const usual = voiceForReply(voices, '', picked, appLanguage)
  const piper = voice && voice !== usual ? piperVoice(voice) : undefined
  if (!piper || voiceFiles('piper', piper.id)) return { voice }
  const languageLabel =
    voices.find(({ id }) => id === piper.id)?.languageLabel ??
    speechLanguageLabel(piper.language, piper.languageLabel)
  return {
    voice: usual,
    offer: { id: piper.id, label: piper.label, languageLabel, bytes: piper.bytes }
  }
}

export async function listVoices(
  onProgress?: (progress: number) => void,
  options: ListVoicesOptions = {}
): Promise<string[]> {
  return (await listVoiceCatalog(onProgress, options)).map(({ id }) => id)
}

/** Download and validate the selected voice once. Cached assets return immediately. */
export async function prepareVoiceAssets(
  voice: string,
  onProgress?: (progress: VoiceDownload) => void
): Promise<void> {
  return withStorageDownload(() => prepareVoiceAssetsInner(voice, onProgress))
}

async function prepareVoiceAssetsInner(
  voice: string,
  onProgress?: (progress: VoiceDownload) => void
): Promise<void> {
  const speakers = speakersOf(voice)
  if (!speakers.length) throw new Error(NO_VOICE_RUNTIME)
  let failed: unknown
  for (const speaker of speakers) {
    if (speaker === 'packed') return
    try {
      await ensureVoiceFiles(speaker, voice, onProgress)
      return
    } catch (error) {
      failed ??= error
      writeDiagnosticLog('tts', 'prepare.failed', { speaker, error: messageOf(error) }, 'warn')
    }
  }
  throw failed
}

/** One finished speech pass: the voice can start on pass 0 while the rest is still being made. */
interface SpeechPass {
  readonly index: number
  readonly count: number
  readonly dataUrl: string
}

interface SynthesizeOptions {
  /** This machine's own voices, even when a remote voice is chosen (a WAV, always). */
  readonly local?: boolean
  /** Each local pass as it is ready, before the joined clip resolves. */
  readonly onPass?: (pass: SpeechPass) => void
  /** Team gateway mode: speak beside other requests, instead of one at a time through the speech job. */
  readonly parallel?: boolean
  /** Stops the voice: the person pressed Stop, or in team mode the client left. */
  readonly signal?: AbortSignal
  /** API callers: while the faster voice is still to download, answer now with the voice this
   *  build ships (a reported fallback) and download it behind the answer. */
  readonly answerWhileDownloading?: boolean
}

/** Synthesize speech for `text`; returns a WAV data URL. */
export async function synthesize(
  text: string,
  voice?: string,
  onProgress?: (progress: VoiceDownload) => void,
  options: SynthesizeOptions = {}
): Promise<{ dataUrl: string }> {
  const requestedAt = Date.now()
  // Team mode: the gateway's speech limiter already bounds how many run at once.
  if (options.parallel)
    return withStorageDownload(() => synthesizeInner(text, voice, onProgress, options, requestedAt))
  // First synthesis can download assets even without an explicit Prepare request. A queue job, so
  // no background model pass starts while the listener waits for this voice.
  return modalityQueue.run(SPEECH_JOB, () => {
    // Stopped while it waited behind another voice.
    options.signal?.throwIfAborted()
    return withStorageDownload(() => synthesizeInner(text, voice, onProgress, options, requestedAt))
  })
}

const wavDataUrl = (wav: Uint8Array): string =>
  `data:audio/wav;base64,${Buffer.from(wav).toString('base64')}`

interface LocalRequest {
  readonly text: string
  readonly voice: string
  readonly model: string
  readonly requestId: string
  readonly onProgress?: (progress: VoiceDownload) => void
  readonly options: SynthesizeOptions
}

/** The text spoken by the first of the voice's speakers that can, with what each other one said in the log. */
async function speakLocally(
  request: LocalRequest
): Promise<Speech & { passes: number; firstPassAt: number; takeover?: string }> {
  const { text, voice, model, requestId, onProgress, options } = request
  const { signal, onPass } = options
  let speakers = speakersOf(voice)
  if (!speakers.length) throw new Error(NO_VOICE_RUNTIME)
  // First run of an API request: the faster voice is still to download. The voice this build ships
  // speaks now, the download runs behind it, and the next request uses the faster voice. If the
  // shipped voice fails, the request waits for the download.
  const downloading =
    options.answerWhileDownloading &&
    speakers[0] === 'kokoro' &&
    speakers.includes('executorch') &&
    !voiceFiles('kokoro', voice) &&
    voiceFiles('executorch', voice) !== undefined
  if (downloading) {
    writeDiagnosticLog('tts', 'voice.downloading', { requestId })
    // A failure is in the log, and the next request tries again.
    void prepareVoiceAssets(voice).catch(() => {})
    speakers = ['executorch', 'kokoro']
  }

  let passes = 1
  let firstPassAt = 0
  let failed: unknown
  for (const speaker of speakers) {
    // Someone may already have heard the last speaker start: this one's passes would play that twice.
    const heard = firstPassAt > 0
    try {
      const speech = await recordAIRequest(
        { modality: 'tts', source: 'Speech attempt', model, request: { text, voice } },
        async (attempt) => {
          const done = await speak(speaker, {
            text,
            voice,
            onProgress,
            signal,
            onPart: (audio, { index, count }) => {
              passes = count
              if (count < 2 || heard) return
              if (index === 0) firstPassAt = Date.now()
              onPass?.({ index, count, dataUrl: wavDataUrl(audio) })
            }
          })
          attempt.update({ backend: done.device, metrics: { engine: done.engine } })
          return done
        }
      )
      const takeover = downloading && speaker === 'executorch' ? VOICE_DOWNLOADING : undefined
      return { ...speech, passes, firstPassAt, takeover }
    } catch (error) {
      // A request whose client left is over: nothing else speaks it.
      signal?.throwIfAborted()
      failed ??= error
      writeDiagnosticLog(
        'tts',
        'speaker.failed',
        { requestId, speaker, error: messageOf(error) },
        'warn'
      )
    }
  }
  throw failed
}

async function synthesizeInner(
  text: string,
  voice: string | undefined,
  onProgress: ((progress: VoiceDownload) => void) | undefined,
  options: SynthesizeOptions,
  requestedAt: number
): Promise<{ dataUrl: string }> {
  return recordAIRequest(
    { modality: 'tts', source: 'Speech synthesis', request: { text, voice } },
    async (log) => {
      // Every voice, local or remote, speaks the same words: emoji are not read aloud.
      const spoken = spokenText(text || '')
      if (!spoken) throw new Error('Nothing to speak.')
      const remote = options.local ? null : getActiveRemoteVisionServerForModality('voice')
      if (remote) {
        log.update({ model: remote.selectedModel, backend: 'Remote' })
        if (remote.provider !== 'openrouter') return synthesizeRemoteVoice(remote, spoken, voice)
        const voices = await listRemoteVoices(remote)
        const chosenVoice = voices.find((candidate) => candidate.id === voice)?.id ?? voices[0]?.id
        if (!chosenVoice) throw new Error('This remote model has no available speakers.')
        log.update({ effectiveRequest: { text: spoken, voice: chosenVoice } })
        return synthesizeRemoteVoice(remote, spoken, chosenVoice)
      }
      const selected = getActiveModal('speech')
      const requestedVoice = chooseVoice(voice, selected) || DEFAULT_VOICE
      // Older releases saved Kokoro voices that the catalogue does not have. Those profiles still speak.
      const chosenVoice = SUPPORTED_VOICES.has(requestedVoice) ? requestedVoice : DEFAULT_VOICE
      const model = selected ?? 'Kokoro'
      log.update({ model, effectiveRequest: { text: spoken, voice: chosenVoice } })
      const parallel = options.parallel
      if (busy && !parallel) throw new Error('Already generating speech. Please wait.')

      if (!parallel) busy = true
      const requestId = `speak-${randomUUID()}`
      const startedAt = Date.now()
      writeDiagnosticLog('tts', 'request.started', {
        requestId,
        chars: spoken.length,
        // Time spent waiting for the speech slot (another voice or dictation ahead of it).
        queuedMs: startedAt - requestedAt
      })

      try {
        const speech = await speakLocally({
          text: spoken,
          voice: chosenVoice,
          model,
          requestId,
          onProgress,
          options
        })
        const { audio: wav, engine, device, passes, firstPassAt, takeover } = speech
        log.update({
          backend: device,
          metrics: {
            engine,
            durationMs: Date.now() - startedAt,
            wavBytes: wav.length,
            ...(takeover ? { takeover } : {})
          }
        })
        writeDiagnosticLog('tts', 'request.completed', {
          requestId,
          durationMs: Date.now() - startedAt,
          // Request to first playable audio: the wait the listener actually feels. Only a caller
          // that takes passes hears the first one early; the rest wait for the whole clip.
          firstAudioMs: (options.onPass && passes > 1 ? firstPassAt : Date.now()) - requestedAt,
          passes,
          wavBytes: wav.length,
          engine,
          device
        })
        return { dataUrl: wavDataUrl(wav) }
      } catch (error) {
        writeDiagnosticLog(
          'tts',
          'request.failed',
          { requestId, durationMs: Date.now() - startedAt, error: messageOf(error) },
          'error'
        )
        throw error
      } finally {
        if (!parallel) busy = false
      }
    }
  )
}
