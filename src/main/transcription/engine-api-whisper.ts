import fs from 'node:fs'
import path from 'node:path'
import { mayUseEngineApi, onEngineApi } from '../model-server/engine-api'

interface WhisperWork {
  modelPath: string
  /** 16 kHz mono WAV. */
  wavPath: string
  language?: string
  prompt?: string
  signal?: AbortSignal
  /** Its engines always drop non-speech sounds and never feed earlier words back; anything else stays here. */
  suppress: boolean
  onBackend: (backend: string) => void
  own: () => Promise<string>
}

/** One recording's words on the engine API where it leads, else on the app's own Whisper. */
export function whisperOnEngineApi(work: WhisperWork): Promise<string> {
  const { modelPath, wavPath, language, prompt, signal, onBackend, own } = work
  return onEngineApi({
    type: 'stt',
    allowed: work.suppress && mayUseEngineApi(),
    model: { file: modelPath },
    body: async (model) => {
      const form = new FormData()
      const bytes = await fs.promises.readFile(wavPath, { signal })
      form.append('file', new Blob([bytes], { type: 'audio/wav' }), path.basename(wavPath))
      form.append('model', model)
      // json (and text) make Whisper skip timestamps, and it then drops words that cross a 30 s window.
      form.append('response_format', 'verbose_json')
      if (language && language !== 'auto') form.append('language', language)
      if (prompt) form.append('prompt', prompt.slice(0, 800))
      const packed = new Response(form)
      return {
        body: new Uint8Array(await packed.arrayBuffer()),
        contentType: packed.headers.get('content-type') ?? ''
      }
    },
    read: ({ body, backend }) => {
      const { text } = JSON.parse(body.toString('utf8')) as { text?: unknown }
      if (typeof text !== 'string') throw new Error('The transcription came back without text.')
      onBackend(backend)
      return text.replace(/\s+/g, ' ').trim()
    },
    own,
    signal
  })
}
