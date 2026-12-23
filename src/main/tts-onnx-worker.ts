import { writeFile } from 'node:fs/promises'
import type { DeviceType, ProgressInfo } from '@huggingface/transformers'
import { KokoroTTS } from 'kokoro-js'
import { configureTransformersEnv } from './embeddings-env'
import { requireModelStorage } from './runtime-env'
import { resolveTransformersPackage } from './model-paths'
import { loadWithOnnxFallback } from './onnx-device'
import type { OnnxDevice } from '@offgrid/models'
import { connectHelper, type HelperPort } from './onnx-host/helper-port'
import { espeakKokoroPhonemes } from './tts-espeak'
import { isPiperVoice } from '@offgrid/speech'
import { preparePiper, synthesizePiper, type PiperDirectories } from './tts-piper'

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX'

/** Sent by the host (tts-onnx.ts) as the helper's first message. */
export interface TtsWorkerInit {
  modelsDir: string
  modelReadDirectories?: string[]
  devices: OnnxDevice[]
}

let port: HelperPort<TtsWorkerRequest>
let modelsDir = ''
let modelReadDirectories: string[] = []
let devices: OnnxDevice[] = ['cpu']

export interface TtsWorkerRequest {
  id: number
  type: 'prepare' | 'synthesize'
  text?: string
  voice: string
  outputPath?: string
  speed?: number
  /** The eSpeak NG voice that phonemizes a non-English voice ('fr'); absent for English. */
  espeakVoice?: string
}

export interface TtsWorkerResponse {
  id: number
  type: 'progress' | 'ready' | 'complete' | 'error'
  device?: string
  fallbackReason?: string
  downloadedBytes?: number
  totalBytes?: number | null
  percentage?: number | null
  currentAsset?: string
  error?: string
}

type KokoroRuntime = Awaited<ReturnType<typeof KokoroTTS.from_pretrained>>

function pcm16Wav(samples: Float32Array, sampleRate: number): Buffer {
  const wav = Buffer.allocUnsafe(44 + samples.length * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] || 0))
    wav.writeInt16LE(Math.round(value * (value < 0 ? 32768 : 32767)), 44 + i * 2)
  }
  return wav
}

let loaded: { runtime: KokoroRuntime; device: DeviceType } | null = null
let loading: Promise<{ runtime: KokoroRuntime; device: DeviceType }> | null = null
const unusableDevices = new Set<DeviceType>()
const lastProgress = new Map<number, number>()

function speechDeviceCandidates(): DeviceType[] {
  return devices
}

function hasAudibleSamples(samples: Float32Array): boolean {
  if (samples.length === 0) return false
  for (const value of samples) {
    if (Number.isFinite(value) && Math.abs(value) > 0.0001) return true
  }
  return false
}

/** Smaller than this, a download is the voice's config and tokenizer, not the voice itself. */
const VOICE_DOWNLOAD_MIN_BYTES = 1_000_000
const filesLoading = new Map<number, Map<string, { loaded: number; total: number }>>()

function reportProgress(id: number, info: ProgressInfo): void {
  // Transformers.js reports each file as it streams; the whole voice is their sum, which is what a
  // person is told (the model streams through the file cache without a combined total of its own).
  // On Core ML that is the full-precision model, larger than the catalog's quantized one.
  if (info.status !== 'progress') return
  const files = filesLoading.get(id) ?? new Map<string, { loaded: number; total: number }>()
  filesLoading.set(id, files)
  files.set(info.file, { loaded: info.loaded, total: info.total })
  let loaded = 0
  let total = 0
  for (const file of files.values()) {
    loaded += file.loaded
    total += file.total
  }
  if (total < VOICE_DOWNLOAD_MIN_BYTES) return
  const percentage = Math.max(0, Math.min(100, Math.floor((loaded / total) * 100)))
  if (lastProgress.get(id) === percentage) return
  lastProgress.set(id, percentage)
  port.post({
    id,
    type: 'progress',
    downloadedBytes: loaded,
    totalBytes: total,
    percentage,
    currentAsset: 'kokoro-onnx'
  } satisfies TtsWorkerResponse)
}

async function runtime(id: number): Promise<{ runtime: KokoroRuntime; device: DeviceType }> {
  if (loaded) return loaded
  loading ??= loadWithOnnxFallback(
    async (device) => {
      // kokoro-js predates the newer ONNX Runtime provider names in its declaration
      // file. Its runtime forwards this value to Transformers.js, which supports
      // Core ML, DirectML, CUDA, WebGPU, and CPU.
      // Core ML runs the FP32 graph: its FP16 graph returned all-NaN audio for some sentences
      // (10 of 10 runs of the same 317-character reply, 2026-10-15, Apple M5) at the same speed.
      let dtype: 'q8' | 'fp32' | 'fp16' =
        device === 'cpu'
          ? 'q8'
          : device === 'webgpu' || device === 'cuda' || device === 'coreml'
            ? 'fp32'
            : 'fp16'
      let cached: string | null = null
      // Reuse a complete FP32 package before downloading another precision.
      for (const candidate of [...new Set([dtype, 'fp32'] as const)]) {
        const weight =
          candidate === 'fp32'
            ? 'model.onnx'
            : candidate === 'q8'
              ? 'model_quantized.onnx'
              : 'model_fp16.onnx'
        cached = resolveTransformersPackage(MODEL_ID, weight, modelReadDirectories)
        if (cached) {
          dtype = candidate
          break
        }
      }
      if (!cached) requireModelStorage(modelsDir)
      configureTransformersEnv(modelsDir, !!cached)
      const runtime = await KokoroTTS.from_pretrained(cached ?? MODEL_ID, {
        // Kokoro's FP16 CUDA graph can return only NaNs on NVIDIA T4. FP32
        // produced finite, audible samples on the packaged Linux test VM.
        dtype,
        ...(cached ? { local_files_only: true } : {}),
        device: device as 'cpu',
        progress_callback: (info) => reportProgress(id, info)
      })
      return runtime
    },
    speechDeviceCandidates().filter((device) => !unusableDevices.has(device))
  )
    .then((value) => {
      port.post({
        id,
        type: 'ready',
        device: value.device,
        fallbackReason: value.fallbackReason
      } satisfies TtsWorkerResponse)
      loaded = value
      return value
    })
    .catch((error) => {
      loading = null
      throw error
    })
  return loading
}

/** English through kokoro-js's own phonemizer; every other language through eSpeak NG, then the
 *  same model and the voice's own style (kokoro-js bundles every v1.0 voice). */
async function generate(
  kokoro: KokoroRuntime,
  request: TtsWorkerRequest
): ReturnType<KokoroRuntime['generate']> {
  const options = { voice: request.voice as never, speed: request.speed ?? 1 }
  if (!request.espeakVoice) return kokoro.generate(request.text ?? '', options)
  const phonemes = await espeakKokoroPhonemes(request.text ?? '', request.espeakVoice)
  const { input_ids } = kokoro.tokenizer(phonemes, { truncation: true })
  return kokoro.generate_from_ids(input_ids, options)
}

async function synthesizeWithFallback(request: TtsWorkerRequest): Promise<DeviceType> {
  if (!request.text || !request.outputPath) throw new Error('Speech request is incomplete.')
  const failures: string[] = []
  const maxAttempts = speechDeviceCandidates().length
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const selected = await runtime(request.id)
    try {
      const audio = await generate(selected.runtime, request)
      if (!hasAudibleSamples(audio.data)) throw new Error('Speech engine returned silent audio.')
      // Chromium's RDP audio path can advance through float WAV data without
      // sending audible samples. PCM16 works with the RDP sink and browsers.
      await writeFile(request.outputPath, pcm16Wav(audio.data, audio.sampling_rate))
      return selected.device
    } catch (error) {
      failures.push(`${selected.device}: ${error instanceof Error ? error.message : String(error)}`)
      unusableDevices.add(selected.device)
      loaded = null
      loading = null
      await (selected.runtime as Partial<typeof selected.runtime>).model?.dispose().catch(() => {})
      if (unusableDevices.size >= maxAttempts) break
    }
  }
  throw new Error(`No speech backend produced audio. ${failures.join(' | ')}`)
}

function piperDirectories(): PiperDirectories {
  return { modelsDir, readDirectories: modelReadDirectories }
}

/** A Piper voice's download, reported as the Kokoro one is. */
function piperProgress(id: number): (downloadedBytes: number, totalBytes: number) => void {
  return (downloadedBytes, totalBytes) => {
    const percentage = Math.floor((downloadedBytes / totalBytes) * 100)
    if (lastProgress.get(id) === percentage) return
    lastProgress.set(id, percentage)
    port.post({
      id,
      type: 'progress',
      downloadedBytes,
      totalBytes,
      percentage,
      currentAsset: 'piper-voice'
    } satisfies TtsWorkerResponse)
  }
}

let piperReported = false

/** Tell the host the voice engine is up once a Piper voice has loaded, as Kokoro does, so Settings
 *  stops showing "Loading model…". */
function reportPiperReady(id: number): void {
  if (piperReported) return
  piperReported = true
  port.post({ id, type: 'ready', device: 'cpu' } satisfies TtsWorkerResponse)
}

/** A Piper voice (CPU: a 60 MB model that speaks faster than real time without a GPU). */
async function handlePiper(request: TtsWorkerRequest): Promise<string> {
  if (request.type === 'prepare') {
    await preparePiper(request.voice, piperDirectories(), piperProgress(request.id))
    reportPiperReady(request.id)
    return 'cpu'
  }
  if (!request.text || !request.outputPath) throw new Error('Speech request is incomplete.')
  const audio = await synthesizePiper(
    request.voice,
    request.text,
    request.speed ?? 1,
    piperDirectories(),
    piperProgress(request.id)
  )
  reportPiperReady(request.id)
  if (!hasAudibleSamples(audio.samples)) throw new Error('Speech engine returned silent audio.')
  await writeFile(request.outputPath, pcm16Wav(audio.samples, audio.sampleRate))
  return 'cpu'
}

function handle(request: TtsWorkerRequest): void {
  void (async () => {
    try {
      const device = isPiperVoice(request.voice)
        ? await handlePiper(request)
        : request.type === 'synthesize'
          ? await synthesizeWithFallback(request)
          : (await runtime(request.id)).device
      port.post({
        id: request.id,
        type: 'complete',
        device
      } satisfies TtsWorkerResponse)
    } catch (error) {
      port.post({
        id: request.id,
        type: 'error',
        error: error instanceof Error ? error.message : String(error)
      } satisfies TtsWorkerResponse)
    }
  })()
}

void connectHelper<TtsWorkerInit, TtsWorkerRequest>().then(({ init, port: connected }) => {
  port = connected
  modelsDir = init.modelsDir
  modelReadDirectories = init.modelReadDirectories ?? [init.modelsDir]
  devices = init.devices
  configureTransformersEnv(modelsDir)
  port.onRequest(handle)
})
