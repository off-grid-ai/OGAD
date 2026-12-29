import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { askEngine, withRanOnFrame } from '../lemonade-host'

let server: http.Server | undefined

afterEach(async () => {
  await new Promise((done) => server?.close(done) ?? done(undefined))
  server = undefined
})

/** Lemonade over the network: it drops the connection of the first `drops` chat requests, then answers. */
async function lemonade(drops: number): Promise<{ url: string; chats: () => number }> {
  let chats = 0
  server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/api/v1/chat/completions') {
        chats += 1
        if (chats <= drops) {
          req.socket.destroy()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: 'Paris.' } }] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, chats: () => chats }
}

const chat = { body: JSON.stringify({ messages: [] }), contentType: 'application/json' }

describe('askEngine', () => {
  it('sends a chat again on a new connection when Lemonade dropped the one it was sent on', async () => {
    const api = await lemonade(1)
    const reply = await askEngine({ url: api.url }, 'chat', 'qwen3-0.6b-anemll', chat)
    expect(JSON.parse(reply.body.toString('utf8')).choices[0].message.content).toBe('Paris.')
    expect(api.chats()).toBe(2)
  })

  it('sends it again only once: a second dropped connection is a failure', async () => {
    const api = await lemonade(2)
    await expect(askEngine({ url: api.url }, 'chat', 'qwen3-0.6b-anemll', chat)).rejects.toThrow()
    expect(api.chats()).toBe(2)
  })
})

describe('withRanOnFrame', () => {
  const ranOn = {
    runtime: 'mlx',
    device: 'metal',
    fallback_from: []
  } as unknown as Parameters<typeof withRanOnFrame>[0]

  async function through(chunks: string[]): Promise<string> {
    const out: Buffer[] = []
    const stream = withRanOnFrame(ranOn)
    stream.on('data', (chunk: Buffer) => out.push(chunk))
    const ended = new Promise((done) => stream.on('end', done))
    for (const chunk of chunks) stream.write(Buffer.from(chunk))
    stream.end()
    await ended
    return Buffer.concat(out).toString('utf8')
  }

  const frames = (text: string): unknown[] =>
    text
      .split('\n\n')
      .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
      .map((line) => JSON.parse(line.slice(6)))

  it('puts where a streamed reply ran in a last frame before [DONE], keeping every word', async () => {
    const text = await through([
      'data: {"choices":[{"delta":{"content":"Pa"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ris"}}]}\n\nda',
      'ta: [DO',
      'NE]\n\n'
    ])
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true)
    const all = frames(text) as Array<{
      choices: Array<{ delta?: { content?: string } }>
      ran_on?: unknown
    }>
    expect(all.map((frame) => frame.choices[0]?.delta?.content ?? '').join('')).toBe('Paris')
    expect(all.at(-1)?.ran_on).toEqual(ranOn)
    expect(all.filter((frame) => frame.ran_on)).toHaveLength(1)
  })

  it('adds the frame at the end of a stream that has no [DONE] line', async () => {
    const text = await through(['data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'])
    const all = frames(text) as Array<{ ran_on?: unknown }>
    expect(all).toHaveLength(2)
    expect(all.at(-1)?.ran_on).toEqual(ranOn)
  })
})
