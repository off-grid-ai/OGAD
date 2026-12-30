// Phonemes for every voice that is not English Kokoro, inside the voice helper (tts-onnx-worker).
// Kokoro v1.0 was trained on eSpeak NG phonemes for French, Spanish, Italian, Portuguese and Hindi, and
// every Piper voice on eSpeak NG phonemes of its language; kokoro-js ships an English-only eSpeak, so
// this loads the full eSpeak NG (WebAssembly, every OS, offline).

import { KOKORO_VOICE_CATALOG } from '@offgrid/speech'
import {
  joinPhonemeSegments,
  kokoroEspeakVoice,
  kokoroPhonemes,
  onnxSpeaksLanguage,
  phonemeSegments,
  piperPhonemes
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

/** `text` phonemized by the eSpeak NG voice `espeakVoice` ('fr', 'pt-br', ...), each word run turned
 *  into an engine's phonemes by `toPhonemes`, punctuation kept where eSpeak drops it. */
async function espeakPhonemes(
  text: string,
  espeakVoice: string,
  toPhonemes: (ipa: string) => string
): Promise<string> {
  const worker = await espeakWorker()
  // set_voice returns 0 on success; a voice eSpeak lacks would read French as English.
  if (worker.set_voice(espeakVoice) !== 0) {
    throw new Error(`The phonemizer has no ${espeakVoice} voice.`)
  }
  return joinPhonemeSegments(
    phonemeSegments(text).map(({ lead, words, punctuation }) => {
      const result = words ? worker.synthesize_ipa(words) : { code: 0, ipa: '' }
      if (result.code !== 0) throw new Error(`The phonemizer could not read: ${words}`)
      return { lead, phonemes: toPhonemes(result.ipa), punctuation }
    })
  )
}

/** Kokoro phonemes for `text` in the eSpeak NG voice `espeakVoice` ('fr', 'pt-br', ...). */
export function espeakKokoroPhonemes(text: string, espeakVoice: string): Promise<string> {
  return espeakPhonemes(text, espeakVoice, kokoroPhonemes)
}

/** Piper phonemes for `text` in the eSpeak NG voice its config names ('de', 'nb', ...). */
export function espeakPiperPhonemes(text: string, espeakVoice: string): Promise<string> {
  return espeakPhonemes(text, espeakVoice, piperPhonemes)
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
