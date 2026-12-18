import { afterEach, describe, expect, it } from 'vitest'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { forgetRemoteServerFacts, streamRemoteChatCompletion } from '../remote-chat'

/**
 * A server that lists its models and then answers every message with a 4xx looked like one that never
 * replies. The stand-in is a real HTTP server that refuses what OpenAI and Ollama refuse.
 */
let server: http.Server | null = null
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
})

type Answer = { status: number; type?: string; body: string }

async function serve(
  answer: (body: Record<string, unknown>) => Answer
): Promise<{ endpoint: string; asked: Record<string, unknown>[] }> {
  const asked: Record<string, unknown>[] = []
  server = http.createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += String(chunk)))
    request.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>
      asked.push(body)
      const { status, type = 'application/json', body: text } = answer(body)
      response.writeHead(status, { 'Content-Type': type })
      response.end(text)
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked }
}

const say = (endpoint: string): ReturnType<typeof streamRemoteChatCompletion> =>
  streamRemoteChatCompletion({
    remote: {
      id: 'other',
      name: 'Other',
      provider: 'custom',
      endpoint,
      model: 'm',
      apiKey: ''
    },
    request: {
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 32,
      temperature: 0.7,
      topK: 20,
      minP: 0.05,
      tools: [{ type: 'function', function: { name: 'f', parameters: {} } }]
    },
    onDelta: () => undefined,
    options: {}
  })

const STREAM = {
  status: 200,
  type: 'text/event-stream',
  body: 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
}

describe('a remote server that refuses part of the request', () => {
  it('still replies, and is not asked the same way twice', async () => {
    const { endpoint, asked } = await serve((body) => {
      if ('top_k' in body)
        return {
          status: 400,
          body: '{"error":{"message":"Unrecognized request argument supplied: top_k"}}'
        }
      if ('tools' in body)
        return { status: 400, body: '{"error":{"message":"gemma3 does not support tools"}}' }
      return STREAM
    })
    expect((await say(endpoint)).content).toBe('hello')
    expect(asked).toHaveLength(3)
    expect((await say(endpoint)).content).toBe('hello')
    expect(asked).toHaveLength(4)
    // Testing or saving the server asks it afresh.
    forgetRemoteServerFacts(endpoint)
    await say(endpoint)
    expect(asked).toHaveLength(7)
  })

  it('reads an answer sent whole instead of streamed', async () => {
    const { endpoint } = await serve(() => ({
      status: 200,
      body: '{\n "choices": [{"message": {"role": "assistant", "content": "hello"}}]\n}'
    }))
    expect((await say(endpoint)).content).toBe('hello')
  })

  it('shows the reason when the refusal is about something else', async () => {
    const { endpoint, asked } = await serve(() => ({
      status: 401,
      body: '{"error":{"message":"Incorrect API key provided"}}'
    }))
    await expect(say(endpoint)).rejects.toThrow('Incorrect API key provided')
    expect(asked).toHaveLength(1)
  })
})
