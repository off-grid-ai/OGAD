// The transcription seam. Everything that turns audio into text depends on this
// interface. ogai-transcription.ts implements it for every model on this computer, through OGAI-E, and
// select.ts for a remote server.

export interface Seg {
  start: number
  end: number
  text: string
}

export interface Transcript {
  text: string
  segments?: Seg[]
  language?: string
}

export interface TranscribeOptions {
  /** Cancel this one transcription.  */
  signal?: AbortSignal
  /** Model file: absolute path, or a filename resolved in the models dir.
   *  Defaults to the user's configured/auto-picked transcription model. */
  model?: string
  /** Spoken-language hint; 'auto' detects. Default 'auto'. */
  language?: string
  /** Leave silence out. Default true. */
  suppressNonSpeech?: boolean
  /** Input is already 16 kHz mono PCM WAV. OGAI-E sees that for itself. */
  alreadyWav16k?: boolean
  /** Initial-prompt text that biases recognition toward custom vocabulary
   *  (names, jargon) — Whisper only. Keep it short. */
  prompt?: string
  /** Return per-utterance timestamped `segments`. Callers
   *  that need to interleave/diarize by time (meetings) set this; plain dictation
   *  leaves it off and reads only `text`. Default false. */
  timestamps?: boolean
}

export interface TranscriptionService {
  /** True when a runtime + a model are installed and transcription can run now. */
  isAvailable(): boolean
  /** Transcribe an audio (or A/V) file at `input.path` to text. */
  transcribe(input: { path: string }, opts?: TranscribeOptions): Promise<Transcript>
}

/** No speech-to-text model is on this computer: the gateway answers it as "download one first". */
export class NoTranscriptionModelError extends Error {
  constructor() {
    super('No transcription model found - download Whisper from Models first.')
    this.name = 'NoTranscriptionModelError'
  }
}
