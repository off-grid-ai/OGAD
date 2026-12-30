// A chat request on the one call: ogai().run({ type: 'chat' }), as the events the app's stream reader takes.
import { ogai } from '../ogai'

/** Sends a chat body and yields its reply, one server event at a time. */
export type ChatRun = (body: Record<string, unknown>, signal: AbortSignal) => AsyncIterable<string>

export async function ogaiChat(): Promise<ChatRun> {
  const ai = await ogai()
  return async function* (body, signal) {
    const { model, messages, stream: _stream, ...params } = body
    const reply = await ai.run(
      {
        type: 'chat',
        model: model as string,
        input: { messages: messages as [] },
        params,
        stream: true
      },
      { signal }
    )
    for await (const event of reply) yield `data: ${JSON.stringify(event)}\n\n`
  }
}
