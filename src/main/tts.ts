import { KOKORO_ON_EXECUTORCH, mayUseEngineApi, onEngineApi } from './model-server/engine-api'
import { withStorageDownload } from './model-storage-guard'
import { beginRuntimeBackend } from './runtime-backends'
// Local text-to-speech through the pinned React Native ExecuTorch Kokoro runtime.
// The runtime lives in its own repository and runs as a child process, so it does
// not add another native inference engine to Electron's main process.

import {
  ExecutorchSpeechRuntime,
  prepareVoice,
  speechCapabilities,
  type DownloadProgress
} from '@offgrid/executorch-speech'
import {
  kokoroVoiceLabel,
  speechLanguageLabel,
  joinPcmWavs,
  speechChunks,
  spokenText,
  voiceForReply,
  piperVoice,
  PIPER_VOICE_CATALOG,
  type RuntimeSpeechVoice
} from '@offgrid/speech'
import fs from 'fs'
import { createHash, randomUUID } from 'node:crypto'
import { recordAIRequest } from './ai-request-log'
import os from 'os'
import path from 'path'
import { getActiveModal } from './active-models'
import { getActiveRemoteVisionServerForModality } from './vision/remote-vision-server'
import { listRemoteVoices, synthesizeRemoteVoice } from './remote-media-runtime'
import { writeDiagnosticLog } from './diagnostics-log'
import { modelsDir, requireModelStorage, resourceDirs } from './runtime-env'
import { modelReadDirectories, resolveIndexedModelPackage } from './model-paths'
import type { ManagedRuntime } from './runtime-manager'
import { modalityQueue, SPEECH_JOB } from './modality-queue/queue'
import { chooseVoice, DEFAULT_VOICE, kokoroEspeakVoice, onnxSpeaksLanguage } from './tts-logic'
import { OnnxSpeechRuntime } from './tts-onnx'
import { piperVoiceOnDisk } from './tts-piper'
import { executorchSpeechBinary, executorchSpeechInstalled } from './runtime-availability'
import { MEDIA_WORKER_IDLE_MS, mayStartMediaWorker } from '@offgrid/models'
import { measuredAvailableMB } from './runtime-manager'

const LANGUAGE_TAGS: Readonly<Record<string, string>> = {
  'en-us': 'en-US',
  'en-gb': 'en-GB'
}
const SUPPORTED_VOICES = new Set([
  ...speechCapabilities.voices.map(({ id }) => id),
  ...PIPER_VOICE_CATALOG.map(({ id }) => id)
])
/** Voices the ONNX Kokoro engine speaks on every OS: English, plus the languages eSpeak NG
 *  phonemizes for it (French, Spanish, Italian, Portuguese, Hindi). The rest need ExecuTorch. */
const ONNX_VOICES = new Set([
  ...speechCapabilities.voices
    .filter(({ language }) => onnxSpeaksLanguage(language))
    .map(({ id }) => id),
  // Piper voices run in the same helper: the languages Kokoro does not speak.
  ...PIPER_VOICE_CATALOG.map(({ id }) => id)
])

/** The eSpeak NG voice a non-English ONNX voice is phonemized with; undefined for English. */
function espeakVoiceFor(voice: string): string | undefined {
  const language = speechCapabilities.voices.find(({ id }) => id === voice)?.language
  return language ? kokoroEspeakVoice(language) : undefined
}
/** Why the first request is spoken by the processor voice: a reported fallback, never a silent one. */
const VOICE_DOWNLOADING =
  'downloading: the voice for this chip is not on disk yet, so the processor voice spoke this request'
/** Kokoro's id in the engine folder. */
const KOKORO_ON_CORE = 'kokoro-82m'

const isKokoroVoice = (voice: string): boolean =>
  speechCapabilities.voices.some(({ id, language }) => id === voice && onnxSpeaksLanguage(language))

/** Text as Kokoro on our own core reads it: English as written, another language as phonemes. */
export async function kokoroCoreInput(
  text: string,
  voice: string
): Promise<{ input: string; raw_prompt?: true }> {
  const language = speechCapabilities.voices.find(({ id }) => id === voice)?.language
  if (!language || !onnxSpeaksLanguage(language))
    throw new Error(`The voice ${voice} is not available on this engine yet.`)
  const espeakVoice = kokoroEspeakVoice(language)
  if (!espeakVoice) return { input: text }
  const { espeakKokoroPhonemes } = await import('./tts-espeak')
  return { input: await espeakKokoroPhonemes(text, espeakVoice), raw_prompt: true }
}

/** The Kokoro voice helper process; index.ts restarts it on wake and after a CUDA check. */
export const ttsOnnxRuntime = new OnnxSpeechRuntime()
const onnxSpeech = ttsOnnxRuntime
/** Extra Kokoro workers for team gateway mode, each its own ONNX session (330 MB each). */
const teamOnnxSpeech: OnnxSpeechRuntime[] = []

/** The least busy Kokoro worker, starting another while every one is busy, `workers` allows and
 *  live memory holds one more voice model; otherwise the request shares the least busy worker. */
function onnxWorker(workers: number): OnnxSpeechRuntime {
  const all = [onnxSpeech, ...teamOnnxSpeech]
  const idle = all.reduce(
    (best, worker) => (worker.inFlight < best.inFlight ? worker : best),
    onnxSpeech
  )
  if (idle.inFlight === 0 || all.length >= workers) return idle
  if (!mayStartMediaWorker(measuredAvailableMB(), KOKORO_MB)) return idle
  const added = new OnnxSpeechRuntime()
  teamOnnxSpeech.push(added)
  scheduleTeamWorkerTrim()
  return added
}

/** Last time each extra worker finished a synthesis. */
const teamWorkerUsedAt = new WeakMap<OnnxSpeechRuntime, number>()
let teamWorkerTrim: ReturnType<typeof setTimeout> | null = null

/** Close extra Kokoro workers that sat idle for MEDIA_WORKER_IDLE_MS, freeing their memory; the
 *  first worker keeps the app's own lifecycle. Re-arms while extra workers remain. */
function scheduleTeamWorkerTrim(): void {
  if (teamWorkerTrim) return
  teamWorkerTrim = setTimeout(() => {
    teamWorkerTrim = null
    const now = Date.now()
    for (const worker of [...teamOnnxSpeech]) {
      const usedAt = teamWorkerUsedAt.get(worker) ?? 0
      if (worker.inFlight === 0 && now - usedAt >= MEDIA_WORKER_IDLE_MS) {
        teamOnnxSpeech.splice(teamOnnxSpeech.indexOf(worker), 1)
        void worker.close()
      }
    }
    if (teamOnnxSpeech.length > 0) scheduleTeamWorkerTrim()
  }, MEDIA_WORKER_IDLE_MS)
  ;(teamWorkerTrim as { unref?: () => void }).unref?.()
}

async function closeTeamOnnxSpeech(): Promise<void> {
  const workers = teamOnnxSpeech.splice(0)
  await Promise.all(workers.map((worker) => worker.close()))
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function executablePath(): string {
  const executable = executorchSpeechBinary()
  if (!executable) throw new Error('The local voice runtime is not installed in this build.')
  return executable
}

/** The files a voice needs, under the names the voice downloader gives them. */
function voiceFiles(voice: string): { name: string; url: string }[] {
  return Object.entries(speechCapabilities.voices.find((entry) => entry.id === voice)?.assets ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([asset, url]) => ({
      name: `${asset}-${createHash('sha256').update(url).digest('hex').slice(0, 12)}-${path.basename(new URL(url).pathname)}`,
      url
    }))
}

const downloadedVoices = (): string => path.join(modelsDir(), '.cache', 'executorch-speech')

/** Where ExecuTorch's voices are: the folder they are downloaded to, then the one this build ships. */
export function executorchVoiceFolders(): { main: string; bundled?: string } | undefined {
  const [main, bundled] = [downloadedVoices(), bundledCacheDirectory()].filter(
    (folder): folder is string =>
      folder !== undefined && fs.existsSync(path.join(folder, 'index.json'))
  )
  return main ? { main, ...(bundled ? { bundled } : {}) } : undefined
}

/** Whether the API's engine finds this voice complete; the app's own engine downloads one that is not. */
function voiceOnDisk(voice: string): boolean {
  const folders = Object.values(executorchVoiceFolders() ?? {})
  const files = voiceFiles(voice)
  return (
    files.length > 0 &&
    files.every(({ name }) => folders.some((folder) => fs.existsSync(path.join(folder, name))))
  )
}

function cacheDirectory(voice: string): string {
  const assets = voiceFiles(voice)
  const bundled = bundledCacheDirectory()
  const cached =
    assets.length &&
    resolveIndexedModelPackage(assets, [
      ...modelReadDirectories().map((root) => path.join(root, '.cache', 'executorch-speech')),
      ...(bundled ? [bundled] : [])
    ])
  if (cached) return cached
  requireModelStorage()
  return downloadedVoices()
}

function bundledCacheDirectory(): string | undefined {
  return [
    ...modelReadDirectories()
      .filter((root) => root !== modelsDir())
      .map((root) => path.join(root, '.cache', 'executorch-speech')),
    ...resourceDirs().map((root) => path.join(root, 'speech-assets')),
    path.resolve(process.cwd(), '../executorch-speech/generated/default-assets')
  ].find((candidate) => fs.existsSync(path.join(candidate, 'index.json')))
}

function runtime(voice: string): ExecutorchSpeechRuntime {
  return new ExecutorchSpeechRuntime(
    cacheDirectory(voice),
    executablePath(),
    bundledCacheDirectory()
  )
}

/** ExecuTorch through the API, which keeps the voice loaded; else the app's own copy of the program. */
async function synthesizeExecutorch(
  input: Parameters<ExecutorchSpeechRuntime['synthesize']>[0],
  { keepOnnx = false, allowed = false, signal }: ExecutorchOptions = {}
): Promise<void> {
  await onEngineApi<void>({
    type: 'tts',
    allowed: allowed && voiceOnDisk(input.voiceId),
    sameEngine: true,
    model: { id: KOKORO_ON_EXECUTORCH },
    body: (model) => ({
      contentType: 'application/json',
      body: JSON.stringify({
        model,
        input: input.text,
        voice: input.voiceId,
        response_format: 'wav'
      })
    }),
    read: ({ body }) => fs.promises.writeFile(input.outputPath, body),
    own: () => synthesizeOwnExecutorch(input, keepOnnx),
    signal
  })
}

interface ExecutorchOptions {
  /** Another request may be using the ONNX voice. */
  keepOnnx?: boolean
  /** Whether the engine API may speak it (mayUseEngineApi where the request began). */
  allowed?: boolean
  signal?: AbortSignal
}

async function synthesizeOwnExecutorch(
  input: Parameters<ExecutorchSpeechRuntime['synthesize']>[0],
  keepOnnx: boolean
): Promise<void> {
  // Team mode runs syntheses side by side: another request may be using the ONNX worker.
  if (!keepOnnx) await onnxSpeech.close()
  const status = beginRuntimeBackend('speech', 'Kokoro')
  try {
    // This bundled native target links the XNNPACK CPU backend only.
    status.ready('CPU (ExecuTorch)')
    await runtime(input.voiceId).synthesize(input)
  } catch (error) {
    status.fail(error)
    throw error
  } finally {
    status.stop()
  }
}

let busy = false

/** The ONNX worker owns accelerated model memory and can be terminated on eviction. */
/** Kokoro's resident cost in MB (the Settings note: on-demand frees about 330 MB). */
const KOKORO_MB = 330

export const ttsRuntime: ManagedRuntime = {
  modality: 'tts',
  footprintMB: () =>
    [onnxSpeech, ...teamOnnxSpeech].filter((worker) => worker.isLoaded()).length * KOKORO_MB,
  expectedMB: () => KOKORO_MB,
  evict: async () => {
    await closeTeamOnnxSpeech()
    await onnxSpeech.close()
  },
  release: async () => {
    await closeTeamOnnxSpeech()
    await onnxSpeech.close()
  }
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
  // Voices the ONNX engine cannot speak need the ExecuTorch runtime; without it, offering them
  // only leads to a download that cannot play.
  const executorch = executorchSpeechInstalled()
  const voices = speechCapabilities.voices
    .filter(({ id }) => executorch || ONNX_VOICES.has(id))
    .map(({ id, language }) => ({
      id,
      label: kokoroVoiceLabel(id),
      language: LANGUAGE_TAGS[language] ?? language,
      languageLabel: speechLanguageLabel(LANGUAGE_TAGS[language] ?? language)
    }))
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
  if (
    !piper ||
    piperVoiceOnDisk(piper.id, { modelsDir: modelsDir(), readDirectories: modelReadDirectories() })
  )
    return { voice }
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
  onProgress?: (progress: DownloadProgress) => void
): Promise<void> {
  return withStorageDownload(() => prepareVoiceAssetsInner(voice, onProgress))
}

async function prepareVoiceAssetsInner(
  voice: string,
  onProgress?: (progress: DownloadProgress) => void
): Promise<void> {
  if (!ONNX_VOICES.has(voice) && !executorchSpeechInstalled()) {
    throw new Error('This voice needs the local voice runtime, which is not in this build.')
  }
  if (ONNX_VOICES.has(voice)) {
    try {
      await onnxSpeech.prepare(voice, onProgress)
      return
    } catch (error) {
      writeDiagnosticLog('tts', 'onnx.prepare.failed', { error: messageOf(error) }, 'warn')
      // A Piper voice has no other runtime to fall back to: say why it failed.
      if (piperVoice(voice)) throw error
    }
  }
  await prepareVoice(cacheDirectory(voice), voice, onProgress, undefined, bundledCacheDirectory())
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
  /** Team gateway mode: run beside other syntheses on up to `workers` Kokoro workers or
   *  ExecuTorch processes, instead of one at a time through the speech job. */
  readonly parallel?: { readonly workers: number }
  /** Stops before the next sentence (team mode: the client left). */
  readonly signal?: AbortSignal
  /** API callers: while the faster voice is still to download, answer now with the voice this
   *  build ships (a reported fallback) and download it behind the answer. */
  readonly answerWhileDownloading?: boolean
}

/** Synthesize speech for `text`; returns a WAV data URL. */
export async function synthesize(
  text: string,
  voice?: string,
  onProgress?: (progress: DownloadProgress) => void,
  options: SynthesizeOptions = {}
): Promise<{ dataUrl: string }> {
  const requestedAt = Date.now()
  const allowed = mayUseEngineApi()
  // Team mode: the gateway's speech limiter already bounds how many run at once.
  if (options.parallel)
    return withStorageDownload(() =>
      synthesizeInner(text, voice, onProgress, options, requestedAt, allowed)
    )
  // First synthesis can download assets even without an explicit Prepare request. A queue job, so
  // no background model pass starts while the listener waits for this voice.
  return modalityQueue.run(SPEECH_JOB, () =>
    withStorageDownload(() =>
      synthesizeInner(text, voice, onProgress, options, requestedAt, allowed)
    )
  )
}

const wavDataUrl = (wav: Uint8Array): string =>
  `data:audio/wav;base64,${Buffer.from(wav).toString('base64')}`

/**
 * Kokoro reads at most ~510 phoneme tokens at once and drops the rest, so a reply is spoken in
 * passes (`speechChunks`) and joined into one WAV at `outputPath`. Pass 0 is the first sentence
 * alone, handed to `onPass` as soon as it is ready so the voice can start. Returns the device used
 * and when the first pass was ready.
 */
async function synthesizeOnnxPasses(input: {
  readonly text: string
  readonly voice: string
  readonly outputPath: string
  readonly onProgress?: (progress: DownloadProgress) => void
  readonly onPass?: (pass: SpeechPass) => void
  readonly engine?: OnnxSpeechRuntime
  readonly signal?: AbortSignal
  /** Whether the engine API may speak it (mayUseEngineApi where the request began). */
  readonly allowed: boolean
}): Promise<{ device: string; engine: string; passes: number; firstPassAt: number }> {
  const passes = speechChunks(input.text)
  if (passes.length === 0) throw new Error('Nothing to speak.')
  const wavs: Uint8Array[] = []
  let device = 'cpu'
  let spokenBy = 'onnxruntime'
  let firstPassAt = 0
  const onnxPass = async (text: string, passPath: string): Promise<Uint8Array> => {
    const engine = input.engine ?? onnxSpeech
    teamWorkerUsedAt.set(engine, Date.now())
    spokenBy = 'onnxruntime'
    device = await engine.synthesize({
      text,
      voice: input.voice,
      espeakVoice: espeakVoiceFor(input.voice),
      outputPath: passPath,
      onProgress: input.onProgress
    })
    return fs.promises.readFile(passPath)
  }
  try {
    for (const [index, text] of passes.entries()) {
      input.signal?.throwIfAborted()
      const passPath = `${input.outputPath}.${index}.wav`
      const wav = await onEngineApi<Uint8Array>({
        type: 'tts',
        allowed: input.allowed && isKokoroVoice(input.voice),
        model: { id: KOKORO_ON_CORE },
        body: async (model) => ({
          contentType: 'application/json',
          body: JSON.stringify({
            model,
            voice: input.voice,
            response_format: 'wav',
            ...(await kokoroCoreInput(text, input.voice))
          })
        }),
        read: ({ body, backend }) => {
          if (!body.subarray(44).some(Boolean)) throw new Error('The voice came back silent.')
          device = backend
          spokenBy = 'lemonade'
          return body
        },
        own: () => onnxPass(text, passPath),
        signal: input.signal
      })
      wavs.push(wav)
      if (index === 0) firstPassAt = Date.now()
      if (passes.length > 1)
        input.onPass?.({ index, count: passes.length, dataUrl: wavDataUrl(wav) })
    }
  } finally {
    await Promise.all(
      passes.map((_, index) =>
        fs.promises.unlink(`${input.outputPath}.${index}.wav`).catch(() => {})
      )
    )
  }
  const joined = wavs.length === 1 ? wavs[0] : joinPcmWavs(wavs)
  if (!joined) throw new Error('Speech passes could not be joined into one clip.')
  await fs.promises.writeFile(input.outputPath, joined)
  return { device, engine: spokenBy, passes: passes.length, firstPassAt }
}

async function synthesizeInner(
  text: string,
  voice: string | undefined,
  onProgress: ((progress: DownloadProgress) => void) | undefined,
  options: SynthesizeOptions,
  requestedAt: number,
  allowed: boolean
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
      // Older releases persisted Kokoro voices that the ExecuTorch catalogue does not contain.
      // Keep those profiles able to speak after upgrade; the runtime manifest remains the voice SSOT.
      const chosenVoice = SUPPORTED_VOICES.has(requestedVoice) ? requestedVoice : DEFAULT_VOICE
      const input = spoken
      log.update({
        model: selected ?? 'Kokoro',
        effectiveRequest: { text: input.slice(0, 2000), voice: chosenVoice }
      })
      const parallel = options.parallel
      if (busy && !parallel) throw new Error('Already generating speech. Please wait.')

      if (!parallel) busy = true
      const requestId = parallel
        ? `speak-${process.pid}-${Date.now()}-${randomUUID()}`
        : `speak-${process.pid}-${Date.now()}`
      const outputPath = path.join(os.tmpdir(), `offgrid-tts-${requestId}.wav`)
      const startedAt = Date.now()
      writeDiagnosticLog('tts', 'request.started', {
        requestId,
        chars: input.length,
        // Time spent waiting for the speech slot (another voice or dictation ahead of it).
        queuedMs: startedAt - requestedAt,
        engine: ONNX_VOICES.has(chosenVoice) ? 'onnxruntime' : 'executorch'
      })

      try {
        let engine = 'executorch'
        let device = 'cpu'
        let passes = 1
        let firstPassAt = 0
        // First run of an API request: the faster voice is still to download. The voice this
        // build ships speaks now, the download runs behind it, and the next request uses the
        // faster voice. If the shipped voice fails, the request waits for the download as before.
        let answered = false
        if (
          options.answerWhileDownloading &&
          isKokoroVoice(chosenVoice) &&
          executorchSpeechInstalled() &&
          onnxSpeech.needsDownload()
        ) {
          writeDiagnosticLog('tts', 'onnx.downloading', { requestId })
          void prepareVoiceAssets(chosenVoice).catch((error) =>
            writeDiagnosticLog('tts', 'onnx.prepare.failed', { error: messageOf(error) }, 'warn')
          )
          try {
            await synthesizeExecutorch(
              {
                text: input.slice(0, 2000),
                voiceId: chosenVoice,
                outputPath,
                onDownloadProgress: onProgress
              },
              { keepOnnx: true, allowed, signal: options.signal }
            )
            log.update({ metrics: { takeover: VOICE_DOWNLOADING } })
            answered = true
          } catch (error) {
            options.signal?.throwIfAborted()
            writeDiagnosticLog(
              'tts',
              'executorch.first-run.failed',
              { requestId, error: messageOf(error) },
              'warn'
            )
          }
        }
        if (answered) {
          // Answered by the shipped voice while the faster one downloads.
        } else if (ONNX_VOICES.has(chosenVoice)) {
          try {
            const result = await recordAIRequest(
              {
                modality: 'tts',
                source: 'ONNX speech attempt',
                model: selected ?? 'Kokoro',
                request: { text: input.slice(0, 2000), voice: chosenVoice }
              },
              async (attempt) => {
                const done = await synthesizeOnnxPasses({
                  text: input,
                  voice: chosenVoice,
                  outputPath,
                  onProgress,
                  onPass: options.onPass,
                  signal: options.signal,
                  allowed,
                  ...(parallel ? { engine: onnxWorker(parallel.workers) } : {})
                })
                attempt.update({ backend: done.device, metrics: { engine: done.engine } })
                return done
              }
            )
            device = result.device
            passes = result.passes
            firstPassAt = result.firstPassAt
            engine = result.engine
          } catch (error) {
            // A request whose client left is over: it does not fall back to another engine.
            options.signal?.throwIfAborted()
            writeDiagnosticLog(
              'tts',
              'onnx.fallback',
              { requestId, error: messageOf(error) },
              'warn'
            )
            await synthesizeExecutorch(
              {
                text: input.slice(0, 2000),
                voiceId: chosenVoice,
                outputPath,
                onDownloadProgress: onProgress
              },
              { keepOnnx: !!parallel, allowed, signal: options.signal }
            )
          }
        } else {
          await synthesizeExecutorch(
            {
              text: input.slice(0, 2000),
              voiceId: chosenVoice,
              outputPath,
              onDownloadProgress: onProgress
            },
            { keepOnnx: !!parallel, allowed, signal: options.signal }
          )
        }
        const wav = await fs.promises.readFile(outputPath)
        log.update({
          backend: device,
          metrics: { engine, durationMs: Date.now() - startedAt, wavBytes: wav.length }
        })
        if (wav.length <= 44) throw new Error('The local voice runtime returned empty audio.')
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
        void fs.promises.unlink(outputPath).catch(() => {})
      }
    }
  )
}
