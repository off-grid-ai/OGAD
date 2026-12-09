// Phonemes for Kokoro's non-English voices, inside the voice helper (tts-onnx-worker). Kokoro v1.0
// was trained on eSpeak NG phonemes for French, Spanish, Italian, Portuguese and Hindi; kokoro-js
// ships an English-only eSpeak, so this loads the full eSpeak NG (WebAssembly, every OS, offline).

import { joinPhonemeSegments, kokoroPhonemes, phonemeSegments } from './tts-logic'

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

/** Kokoro phonemes for `text` in the eSpeak NG voice `espeakVoice` ('fr', 'pt-br', ...). */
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
