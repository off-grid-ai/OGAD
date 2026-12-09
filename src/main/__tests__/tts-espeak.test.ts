import { describe, expect, it } from 'vitest'
import { espeakKokoroPhonemes } from '../tts-espeak'

describe('espeakKokoroPhonemes', () => {
  it('phonemizes French with the real eSpeak NG, keeping its punctuation', async () => {
    expect(await espeakKokoroPhonemes("Bonjour, comment allez-vous aujourd'hui ?", 'fr')).toBe(
      'bɔ̃ʒˈuʁ, kɔmˌɑ̃ alˈevuz oʒuʁdyˈi?'
    )
  })

  it('reads Spanish and Hindi in their own voices, not English', async () => {
    expect(await espeakKokoroPhonemes('Hola, ¿cómo estás?', 'es')).toBe('ˈola, ¿kˈomo estˈas?')
    expect(await espeakKokoroPhonemes('नमस्ते दोस्त', 'hi')).toBe('nəmˈʌsteː dˈoːst')
  })

  it('refuses a voice eSpeak does not have rather than reading it as English', async () => {
    await expect(espeakKokoroPhonemes('Bonjour', 'xx-nope')).rejects.toThrow(/no xx-nope voice/)
  })
})

describe('espeakPiperPhonemes', () => {
  it('gives Piper the German phonemes eSpeak writes, punctuation kept', async () => {
    const { espeakPiperPhonemes } = await import('../tts-espeak')
    expect(await espeakPiperPhonemes('Guten Tag, wie geht es?', 'de')).toBe(
      'ɡˈuːtən tˈɑːk, viː ɡˈeːt ɛs?'
    )
  })
})
