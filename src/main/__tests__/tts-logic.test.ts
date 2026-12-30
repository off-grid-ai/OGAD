/**
 * Unit tests for the pure TTS helpers: voice selection, and Kokoro's and Piper's phonemes.
 */
import { describe, it, expect } from 'vitest'
import {
  joinPhonemeSegments,
  kokoroEspeakVoice,
  kokoroPhonemes,
  onnxSpeaksLanguage,
  phonemeSegments,
  piperPhonemeIds,
  piperPhonemes,
  chooseVoice,
  DEFAULT_VOICE
} from '../tts-logic'

// Note: markdown -> speakable text moved to the renderer (src/renderer/.../speakable.ts),
// which parses with the chat UI's real markdown AST. Its tests live beside it. This
// service no longer parses markdown (SRP: it synthesizes plain text), so there is no
// toSpeakableText here to test.

describe('chooseVoice — explicit > valid stored selection > default', () => {
  it("caller's explicit voice always wins", () => {
    expect(chooseVoice('am_michael', 'af_bella')).toBe('am_michael')
    expect(chooseVoice('am_michael', 'not-a-voice-id')).toBe('am_michael')
    expect(chooseVoice('am_michael', null)).toBe('am_michael')
  })

  it('a valid stored selection (xx_name shape) is used when no explicit voice', () => {
    expect(chooseVoice(undefined, 'af_heart')).toBe('af_heart')
    expect(chooseVoice(undefined, 'am_michael')).toBe('am_michael')
    // case-insensitive on the two-letter lang + name
    expect(chooseVoice(undefined, 'AF_Heart')).toBe('AF_Heart')
  })

  it('an invalid stored selection (a model id, not a voice) falls back to default', () => {
    expect(chooseVoice(undefined, 'kokoro-82m')).toBe(DEFAULT_VOICE)
    expect(chooseVoice(undefined, 'gemma-3n')).toBe(DEFAULT_VOICE)
    expect(chooseVoice(undefined, 'af')).toBe(DEFAULT_VOICE) // no _name segment
  })

  it('no voice and no selection → default', () => {
    expect(chooseVoice(undefined, null)).toBe(DEFAULT_VOICE)
    expect(chooseVoice(undefined, undefined)).toBe(DEFAULT_VOICE)
    expect(chooseVoice('', null)).toBe(DEFAULT_VOICE)
  })
})

describe('non-English Kokoro voices on the ONNX engine', () => {
  it('speaks English and the eSpeak languages everywhere; the rest need ExecuTorch', () => {
    for (const language of ['en-us', 'en-gb', 'fr', 'es', 'it', 'pt', 'hi'])
      expect(onnxSpeaksLanguage(language)).toBe(true)
    for (const language of ['de', 'pl', 'ja', 'zh'])
      expect(onnxSpeaksLanguage(language)).toBe(false)
    expect(kokoroEspeakVoice('fr')).toBe('fr')
    expect(kokoroEspeakVoice('pt')).toBe('pt-br')
    expect(kokoroEspeakVoice('en-us')).toBeUndefined()
  })

  it("turns eSpeak's phonemes into Kokoro's symbols, without flags or hyphens", () => {
    expect(kokoroPhonemes('b_ɔ̃_ʒ_ˈu_ʁ\nʒ_ə- s_y_ˌi')).toBe('bɔ̃ʒˈuʁ ʒə syˌi')
    expect(kokoroPhonemes('tʃ_ˈa_o b_ˈeɪ_ŋ d_ʒ_a')).toBe('ʧˈao bˈAŋ dʒa')
    expect(kokoroPhonemes('(en)_l_ə__(hi) n_ˈɔː')).toBe('lə nˈɔː')
  })

  it('keeps the punctuation eSpeak drops, opening marks before their words', () => {
    expect(phonemeSegments('¿Cómo estás? «Bien», dijo (él).')).toEqual([
      { lead: '¿', words: 'Cómo estás', punctuation: '?' },
      { lead: '«', words: 'Bien', punctuation: '»,' },
      { lead: '', words: 'dijo', punctuation: '' },
      { lead: '«', words: 'él', punctuation: '».' }
    ])
    // A number keeps its decimal comma, so eSpeak says "trois virgule quatorze".
    expect(phonemeSegments('Il coûte 3,14 euros, ou 1.000 au total.')).toEqual([
      { lead: '', words: 'Il coûte 3,14 euros', punctuation: ',' },
      { lead: '', words: 'ou 1.000 au total', punctuation: '.' }
    ])
    // Marks after a space still close the words before them.
    expect(phonemeSegments('Bonjour!  ?')).toEqual([
      { lead: '', words: 'Bonjour', punctuation: '!?' }
    ])
    expect(
      joinPhonemeSegments([
        { lead: '', phonemes: 'bɔ̃ʒˈuʁ', punctuation: ',' },
        { lead: '¿', phonemes: 'kˈomo', punctuation: '?' }
      ])
    ).toBe('bɔ̃ʒˈuʁ, ¿kˈomo?')
  })
})

describe('Piper voices', () => {
  it('reads eSpeak phonemes unchanged, without separators, flags or hyphens', () => {
    expect(piperPhonemes('ɡ_ˈuː_t_ə_n t_ˈaː_k\n(en)_d_ʒ_ə-(de)')).toBe('ɡˈuːtən tˈaːk dʒə')
  })

  it('builds the model input as Piper does: ^, pad, each code point and pad, $', () => {
    const idMap = { _: [0], '^': [1], $: [2], ' ': [3], a: [4], ˈ: [5], ',': [6] }
    expect(piperPhonemeIds('ˈa a,', idMap)).toEqual([1, 0, 5, 0, 4, 0, 3, 0, 4, 0, 6, 0, 2])
    // A code point the voice does not know is skipped, not sent as a wrong id.
    expect(piperPhonemeIds('aɬ', idMap)).toEqual([1, 0, 4, 0, 2])
  })

  it('keeps a saved Piper voice as the voice to speak with', () => {
    expect(chooseVoice(undefined, 'piper:de_DE-thorsten-medium')).toBe(
      'piper:de_DE-thorsten-medium'
    )
  })
})
