// Phonemes for a Kokoro voice that is not English, for a request to our API's own core. Kokoro v1.0 was trained on
// eSpeak NG phonemes for French, Spanish, Italian, Portuguese and Hindi: this loads eSpeak NG (WebAssembly, offline).

import { KOKORO_VOICE_CATALOG } from '@offgrid/speech'
import {
  joinPhonemeSegments,
  kokoroEspeakVoice,
  kokoroPhonemes,
  onnxSpeaksLanguage,
  phonemeSegments
} from './tts-logic'

interface EspeakWorker {
  set_voice(name: string): number
  synthesize_ipa(text: string): { code: number; ipa: string }
}

let espeak: Promise<EspeakWorker> | null = null

function espeakWorker(): Promise<EspeakWorker> {
  espeak ??= import('@echogarden/espeak-ng-emscripten')
    .then(async ({ default: initialize }) => {
      const module = (await initialize()) as {
        eSpeakNGWorker: new () => EspeakWorker
      }
      return new module.eSpeakNGWorker()
    })
    .catch((error) => {
      espeak = null
      throw error
    })
  return espeak
}

/** Kokoro phonemes for `text` in the eSpeak NG voice `espeakVoice` ('fr', 'pt-br', ...), with the punctuation eSpeak
 *  drops. */
export async function espeakKokoroPhonemes(text: string, espeakVoice: string): Promise<string> {
  const worker = await espeakWorker()
  // set_voice returns 0 on success; a voice eSpeak lacks would read French as English.
  if (worker.set_voice(espeakVoice) !== 0) {
    throw new Error(`The phonemizer has no ${espeakVoice} voice.`)
  }
  return joinPhonemeSegments(
    phonemeSegments(text).map(({ lead, words, punctuation }) => {
      const result = words ? worker.synthesize_ipa(words) : { code: 0, ipa: '' }
      if (result.code !== 0) throw new Error(`The phonemizer could not read: ${words}`)
      return { lead, phonemes: kokoroPhonemes(result.ipa), punctuation }
    })
  )
}

/** Text as Kokoro on our own core reads it: English as written, another language as phonemes. */
export async function kokoroCoreInput(
  text: string,
  voice: string
): Promise<{ input: string; raw_prompt?: true }> {
  const language = KOKORO_VOICE_CATALOG.find(({ id }) => id === voice)?.language
  if (!language || !onnxSpeaksLanguage(language))
    throw new Error(`The voice ${voice} is not available on this engine yet.`)
  const espeakVoice = kokoroEspeakVoice(language)
  if (!espeakVoice) return { input: text }
  return { input: await espeakKokoroPhonemes(text, espeakVoice), raw_prompt: true }
}
