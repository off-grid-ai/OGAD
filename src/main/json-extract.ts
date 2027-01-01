import { THINKING_MARKS, withoutThinking } from 'ogai-e'

/** A model that closes its thinking twice was still thinking in between, so its object follows the last close. */
function afterLastThought(text: string): string {
  const ends = THINKING_MARKS.map(({ close }) => text.lastIndexOf(close) + close.length)
    .filter((end, mark) => end >= THINKING_MARKS[mark]!.close.length)
    .map((end) => text.slice(end))
    // Nothing after it is a stray close, and the object came before it.
    .filter((rest) => rest.trim())
  return ends.sort((a, b) => a.length - b.length)[0] ?? text
}

/**
 * Pull the JSON object out of a model reply.
 *
 * A reasoning model emits a `<think>…</think>` block (and sometimes stray prose)
 * before the JSON, which a raw `JSON.parse` rejects - the rail then reads it as
 * "did not parse" and loops. OGAI-E takes the thinking out, then this takes
 * the outermost `{ … }`. Returns that slice, or null when there is no object:
 * one the model only thought about is not its decision, even in a reply that
 * never got past its thinking.
 *
 * Shared by every rail that asks a general chat model for a JSON step (the AX
 * rail and the web rail), so the fix lives in one place.
 */
export function extractJsonObject(raw: string): string | null {
  const text = afterLastThought(withoutThinking(raw))
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) {
    return null
  }
  return text.slice(start, end + 1)
}
