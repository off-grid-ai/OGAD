// What the voices need to know that takes no engine: which voice to speak with, and which languages Kokoro speaks.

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

/** True when the ONNX Kokoro engine (every OS) speaks this catalogue language. */
export function onnxSpeaksLanguage(language: string): boolean {
  const code = language.toLowerCase()
  return (
    code === 'en-us' ||
    code === 'en-gb' ||
    ['fr', 'es', 'it', 'pt', 'hi'].includes(code.split('-')[0] ?? '')
  )
}
