// What to tell the user when a model finished without an answer, from why it stopped. Pure.

/**
 * The reason, in plain words. `finishReason` is the provider's stop reason; `maxTokens` the output
 * allowance the turn had.
 */
export function emptyAnswerReason(finishReason: string | null, maxTokens?: number): string {
  if (finishReason === 'length') {
    return `The model used its whole output allowance${maxTokens === undefined ? '' : ` (${maxTokens} tokens)`} before it answered, most likely on reasoning. Raise Context size or Max output in Settings > Text, or ask again.`
  }
  if (finishReason === 'content_filter') {
    return 'The model provider blocked this answer. Ask another way, or try another model.'
  }
  return 'The model finished without an answer. Ask again, or try another model.'
}

/** One last request when a turn ends empty: answer from what is already in the conversation. */
const ANSWER_NOW_INSTRUCTION =
  'Answer the user now, in plain text, using the conversation and any tool results above. Keep any reasoning short. Do not call tools.'

/** A message as the chat loop holds it: text, or parts when photos ride along. */
interface Turn {
  role: string
  content?: unknown
}

/**
 * The conversation with that request as the person's words. Never a system message: Qwen's template
 * refuses one after the first. It joins a last user turn, because other templates want turns to alternate.
 */
export function askForAnswerNow<T extends Turn>(messages: readonly T[]): (T | Turn)[] {
  const last = messages.at(-1)
  if (last?.role !== 'user') return [...messages, { role: 'user', content: ANSWER_NOW_INSTRUCTION }]
  const content = Array.isArray(last.content)
    ? [...last.content, { type: 'text', text: ANSWER_NOW_INSTRUCTION }]
    : `${String(last.content ?? '')}\n\n${ANSWER_NOW_INSTRUCTION}`
  return [...messages.slice(0, -1), { ...last, content }]
}
