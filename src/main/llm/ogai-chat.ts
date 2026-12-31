// A chat request on the one call: ogai().run({ type: 'chat' }), as the events the app's stream reader takes.
import type { RunRequest } from '@ogai/sdk'
import { ogai } from '../ogai'

/** Sends a chat body and yields its reply, one server event at a time. */
export type ChatRun = (body: Record<string, unknown>, signal: AbortSignal) => AsyncIterable<string>

/** The one call's request for a chat body. A whole reply and a streamed one ask alike, so the same copy answers both. */
export function chatRequest(body: Record<string, unknown>): RunRequest<'chat'> {
  const { model, messages, stream: _stream, ...params } = body
  return {
    type: 'chat',
    model: model as string,
    // The copy the person chose, on any chip. Only our API's /v1/run moves to a faster MLX copy of it.
    engine: 'llama.cpp',
    provider: { allow_fallbacks: true },
    input: { messages: messages as [] },
    params
  }
}

export async function ogaiChat(): Promise<ChatRun> {
  const ai = await ogai()
  return async function* (body, signal) {
    const reply = await ai.run({ ...chatRequest(body), stream: true }, { signal })
    yield* arrivedTogether(reply)
  }
}

type Arrived = { text: string } | { end: true; failed?: { error: unknown } }

/** The reply's events, with those one network read brought joined: the screen is told once for each read, however
 *  many words it held. */
async function* arrivedTogether(reply: AsyncIterable<unknown>): AsyncGenerator<string> {
  const events = reply[Symbol.asyncIterator]()
  const read = (): Promise<Arrived> =>
    events.next().then(
      ({ done, value }) => (done ? { end: true } : { text: `data: ${JSON.stringify(value)}\n\n` }),
      (error: unknown) => ({ end: true, failed: { error } })
    )
  try {
    let next = read()
    for (;;) {
      let arrived: Arrived | null = await next
      let text = ''
      const restIsLater = new Promise<null>((resolve) => setImmediate(resolve, null))
      while (arrived && 'text' in arrived) {
        text += arrived.text
        next = read()
        arrived = await Promise.race([next, restIsLater])
      }
      if (text) yield text
      if (arrived?.failed) throw arrived.failed.error
      if (arrived) return
    }
  } finally {
    // Not waited for: a reply that is dropped halfway may have nothing more to say for a while.
    void events.return?.().catch(() => {})
  }
}
