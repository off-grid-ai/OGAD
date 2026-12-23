// Pure TTS helpers extracted from tts.ts so they can be unit-tested without
// spawning the Kokoro worker or loading electron. Behaviour is unchanged —
// tts.ts imports these back and uses them exactly as before.

export const DEFAULT_VOICE = 'af_heart'

/** Pick the voice to synthesize with. Caller's explicit `voice` wins; else the
 *  user-selected speech voice IF it looks like a real voice name (e.g. "af_heart")
 *  and not a model id; else the default. Guards against feeding the engine an
 *  invalid voice when a model was picked in the UI. */
export function chooseVoice(voice: string | undefined, sel: string | null | undefined): string {
  return (
    voice ||
    (sel && (/^[a-z]{2}_[a-z]+$/i.test(sel) || /^piper:[\w-]+$/u.test(sel)) ? sel : null) ||
    DEFAULT_VOICE
  )
}

/** onnxruntime's harmless teardown crash — not a real failure if output exists. */
export function isTeardownNoise(err: string): boolean {
  return /mutex lock failed|Session already disposed|libc\+\+abi/i.test(err)
}

export interface ServeMsg {
  ready?: boolean
  id?: string
  ok?: boolean
  error?: string
}

/** Parse one NDJSON line from the resident worker's stdout. A blank line (after
 *  trim) or malformed JSON yields null — the caller skips it. */
export function parseServeLine(line: string): ServeMsg | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as ServeMsg
  } catch {
    return null
  }
}

const TTS_PROGRESS_PREFIX = 'OFFGRID_TTS_PROGRESS '

/** Parse one progress diagnostic from the worker's stderr. Other worker logs
 * remain ordinary diagnostics and malformed progress lines are ignored. */
export function parseTtsProgressLine(line: string): number | null {
  if (!line.startsWith(TTS_PROGRESS_PREFIX)) return null
  try {
    const event = JSON.parse(line.slice(TTS_PROGRESS_PREFIX.length)) as { progress?: unknown }
    if (typeof event.progress !== 'number' || !Number.isFinite(event.progress)) return null
    return Math.max(0, Math.min(100, event.progress))
  } catch {
    return null
  }
}

/** Parse and validate the runtime-owned voice catalogue returned by the worker. */
export function parseRuntimeVoiceCatalog(output: string): RuntimeSpeechVoice[] {
  try {
    const parsed = JSON.parse(output) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (voice): voice is RuntimeSpeechVoice =>
        typeof voice === 'object' &&
        voice !== null &&
        typeof voice.id === 'string' &&
        (voice.label === undefined || typeof voice.label === 'string') &&
        (voice.language === undefined || typeof voice.language === 'string')
    )
  } catch {
    return []
  }
}
import type { RuntimeSpeechVoice } from '@offgrid/speech'

/**
 * The eSpeak NG voice each non-English Kokoro language is phonemized with: the G2P Kokoro v1.0 was
 * trained on (hexgrad/misaki `EspeakG2P`, lang codes f/e/i/p/h). English stays on kokoro-js's own
 * phonemizer. Japanese and Mandarin need their own G2P (misaki ja/zh), so they are not here.
 */
const ESPEAK_VOICE_BY_LANGUAGE: Readonly<Record<string, string>> = {
  fr: 'fr',
  es: 'es',
  it: 'it',
  pt: 'pt-br',
  hi: 'hi'
}

/** The eSpeak NG voice for a Kokoro catalogue language ('fr', 'pt', ...); undefined for English
 *  and for languages the ONNX engine cannot phonemize. */
export function kokoroEspeakVoice(language: string): string | undefined {
  return ESPEAK_VOICE_BY_LANGUAGE[language.toLowerCase().split('-')[0] ?? '']
}

/** True when the ONNX Kokoro engine (every OS) speaks this catalogue language. */
export function onnxSpeaksLanguage(language: string): boolean {
  const code = language.toLowerCase()
  return code === 'en-us' || code === 'en-gb' || kokoroEspeakVoice(code) !== undefined
}

/** eSpeak's primary and secondary stress marks, written before a phoneme. */
const STRESS_MARKS = new Set(['ˈ', 'ˌ'])

/** The longest start of `text` made only of characters in `set`. */
function leadingRun(text: string, set: ReadonlySet<string>): string {
  let run = ''
  for (const char of text) {
    if (!set.has(char)) break
    run += char
  }
  return run
}

/** The longest end of `text` made only of characters in `set`. */
function trailingRun(text: string, set: ReadonlySet<string>): string {
  const chars = [...text]
  let start = chars.length
  while (start > 0 && set.has(chars[start - 1] ?? '')) start -= 1
  return chars.slice(start).join('')
}

/** eSpeak's multi-letter phonemes → Kokoro's single symbols (misaki `EspeakG2P.e2m`). */
const ESPEAK_TO_KOKORO: Readonly<Record<string, string>> = {
  aɪ: 'I',
  aʊ: 'W',
  dz: 'ʣ',
  dʒ: 'ʤ',
  eɪ: 'A',
  oʊ: 'O',
  əʊ: 'Q',
  ss: 'S',
  ts: 'ʦ',
  tʃ: 'ʧ',
  ɔɪ: 'Y'
}

/**
 * One clause of eSpeak IPA, phonemes separated by `_` (`b_ɔ̃_ʒ_ˈu_ʁ`), as Kokoro reads it
 * (`bɔ̃ʒˈuʁ`): multi-letter phonemes become Kokoro's symbols, eSpeak's language flags, hyphens and line breaks go.
 */
export function kokoroPhonemes(espeakIpa: string): string {
  return (
    espeakIpa
      // Language-switch flags (`(en)` around a borrowed word): misaki's `remove-flags`.
      .replace(/\([a-z-]+\)/g, '')
      .split(/\s+/)
      .filter(Boolean)
      .map((word) =>
        word
          .split('_')
          .map((phoneme) => {
            const stress = leadingRun(phoneme, STRESS_MARKS)
            const sound = phoneme.slice(stress.length)
            return stress + (ESPEAK_TO_KOKORO[sound] ?? sound)
          })
          .join('')
          .replace(/-/g, '')
      )
      .filter(Boolean)
      .join(' ')
  )
}

/** Punctuation Kokoro reads as pauses and intonation; eSpeak drops it, so it is kept aside. */
const KOKORO_PUNCTUATION = /[.,!?;:…—–"«»“”()¡¿]+/u

/** Punctuation that opens what follows it (« ¿ ¡ “ and an opening parenthesis). */
const OPENING_PUNCTUATION = new Set(['«', '¿', '¡', '“', '('])

/** Kokoro's vocabulary has no parentheses or en dashes: misaki reads them as « » and —. */
const kokoroPunctuation = (marks: string): string =>
  marks.replace(/\(/g, '«').replace(/\)/g, '»').replace(/–/g, '—')

export interface PhonemeSegment {
  /** Punctuation that opens these words (`¿`, `«`). */
  readonly lead: string
  readonly words: string
  /** Punctuation after these words (`,`, `?`, `...`). */
  readonly punctuation: string
}

/**
 * Text cut into word runs with the punctuation around each, so a phonemizer that drops punctuation
 * (eSpeak) can phonemize the words and Kokoro still hears the commas, questions and full stops.
 */
export function phonemeSegments(text: string): PhonemeSegment[] {
  const segments: PhonemeSegment[] = []
  const pattern = new RegExp(
    `([^${KOKORO_PUNCTUATION.source.slice(1, -2)}]*)(${KOKORO_PUNCTUATION.source})?`,
    'gu'
  )
  let lead = ''
  for (const [, guardedWords = '', marks = ''] of guardNumbers(text).matchAll(pattern)) {
    const words = unguardNumbers(guardedWords)
    if (!words.trim() && !marks) continue
    const opening = trailingRun(marks, OPENING_PUNCTUATION)
    const closing = marks.slice(0, marks.length - opening.length)
    const previous = segments.at(-1)
    if (!words.trim()) {
      // Marks with no words of their own: closing ones end the run before them ("Bonjour! ?"),
      // opening ones open the next run (a reply that starts with « or ¿).
      if (previous) {
        segments[segments.length - 1] = {
          ...previous,
          punctuation: previous.punctuation + kokoroPunctuation(closing)
        }
        lead += opening
      } else {
        lead += marks
      }
      continue
    }
    segments.push({
      lead: kokoroPunctuation(lead),
      words: words.trim(),
      punctuation: kokoroPunctuation(closing)
    })
    lead = opening
  }
  return segments
}

// A comma or full stop between digits is part of the number ("3,14", "1.000"): eSpeak reads it as
// the decimal or grouping separator only when the number reaches it whole.
const NUMBER_COMMA = '\uE000'
const NUMBER_STOP = '\uE001'

function guardNumbers(text: string): string {
  return text.replace(/(\d)([.,])(?=\d)/g, (_, digit: string, mark: string) =>
    digit + (mark === ',' ? NUMBER_COMMA : NUMBER_STOP)
  )
}

function unguardNumbers(text: string): string {
  return text.replaceAll(NUMBER_COMMA, ',').replaceAll(NUMBER_STOP, '.')
}

/** Join phonemized segments the way misaki does: punctuation attached to its words, one space. */
export function joinPhonemeSegments(
  segments: readonly { lead: string; phonemes: string; punctuation: string }[]
): string {
  return segments
    .map(({ lead, phonemes, punctuation }) => `${lead}${phonemes}${punctuation}`)
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** eSpeak's `_`-separated IPA as Piper reads it: the phonemes as eSpeak wrote them (Piper voices were
 *  trained on them unchanged), without language flags, hyphens or line breaks. */
export function piperPhonemes(espeakIpa: string): string {
  return espeakIpa
    .replace(/\([a-z-]+\)/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replace(/[_-]/g, ''))
    .filter(Boolean)
    .join(' ')
}

/** Piper's model input (piper `phonemes_to_ids`): `^`, the pad, every phoneme code point (NFD)
 *  followed by the pad, then `$`. Code points the voice does not know are skipped. */
export function piperPhonemeIds(
  phonemes: string,
  idMap: Readonly<Record<string, readonly number[]>>
): number[] {
  const pad = idMap._ ?? [0]
  const ids = [...(idMap['^'] ?? []), ...pad]
  for (const phoneme of phonemes.normalize('NFD')) {
    const mapped = idMap[phoneme]
    if (mapped) ids.push(...mapped, ...pad)
  }
  ids.push(...(idMap.$ ?? []))
  return ids
}
