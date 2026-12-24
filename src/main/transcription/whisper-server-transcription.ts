import { whisperOnEngineApi } from './engine-api-whisper'
import { nativeBinaryInstalled } from '../backend-facts'
import { randomUUID } from 'crypto'
import fs from 'fs'
import { recordAIRequest } from '../ai-request-log'
import os from 'os'
import path from 'path'
import { decodeToWavArgs, DECODE_TIMEOUT_MS } from './ffmpeg-decode'
import { wavHasSpeech } from './silence-gate'
import { runNativeTranscriptionProcess } from './native-process'
import type { TranscriptionService, Transcript, TranscribeOptions } from './types'
import { ffmpegBin, whisperModel } from './whisper-cli'
import { whisperServer, type WhisperServerService } from './whisper-server'

/** TranscriptionService adapter for the resident process owner. Model selection and
 * input decoding stay separate from the shared server lifecycle and cancellation. */
export class WhisperServerTranscription implements TranscriptionService {
  constructor(private readonly svc: WhisperServerService = whisperServer) {}

  isAvailable(): boolean {
    return nativeBinaryInstalled('stt', 'whisper-server') && !!whisperModel()
  }

  async transcribe(input: { path: string }, opts: TranscribeOptions = {}): Promise<Transcript> {
    return recordAIRequest(
      {
        modality: 'stt',
        source: 'Resident Whisper',
        request: { ...input, ...opts },
        signal: opts.signal
      },
      async (log) => {
        await log.inputFile(input.path)
        opts.signal?.throwIfAborted()
        const model =
          opts.model && path.isAbsolute(opts.model) && fs.existsSync(opts.model)
            ? opts.model
            : whisperModel()
        log.update({ model: model ?? undefined, backend: 'Unknown' })
        if (!model)
          throw new Error('No transcription model found - download Whisper from Models first.')

        let wav = input.path
        let tmp: string | null = null
        if (!opts.alreadyWav16k) {
          const ff = ffmpegBin()
          if (!ff) throw new Error('ffmpeg is required to decode audio and was not found.')
          tmp = path.join(
            os.tmpdir(),
            `offgrid-stt-srv-${Date.now()}-${process.pid}-${randomUUID()}.wav`
          )
          try {
            await runNativeTranscriptionProcess(ff, decodeToWavArgs(input.path, tmp), {
              timeout: DECODE_TIMEOUT_MS,
              signal: opts.signal
            })
          } catch (error) {
            fs.promises.unlink(tmp).catch(() => {})
            throw error
          }
          wav = tmp
        }

        try {
          // Silence goes no further: Whisper would write a word for it (silence-gate.ts).
          if (opts.suppressNonSpeech !== false && !(await wavHasSpeech(wav))) {
            const lang = opts.language && opts.language !== 'auto' ? opts.language : undefined
            return { text: '', language: lang }
          }
          const { language, prompt, signal } = opts
          const text = await whisperOnEngineApi({
            modelPath: model,
            wavPath: wav,
            language,
            prompt,
            signal,
            suppress: opts.suppressNonSpeech !== false,
            onBackend: (backend) => log.update({ backend, metrics: { engine: 'lemonade' } }),
            own: async () => {
              const work = { wavPath: wav, language, prompt, signal }
              return (await this.svc.transcribe({ modelPath: model }, work)).text
            }
          })
          return { text, language: language && language !== 'auto' ? language : undefined }
        } finally {
          if (tmp) fs.promises.unlink(tmp).catch(() => {})
        }
      }
    )
  }
}

export const whisperServerTranscription: TranscriptionService = new WhisperServerTranscription()
