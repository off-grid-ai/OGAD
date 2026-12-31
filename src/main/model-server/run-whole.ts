// A /v1/run request that OGAI-E does from start to end, passed on with its reply as it comes.
import type http from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebStream } from 'node:stream/web'
import { AIRequestHandle } from '../ai-request-log'
import { observeAIResponse } from '../ai-request-log-http'
import { ogaiAddress } from '../ogai'
import { engineBuild, ogaiEngineDir } from '../runtime-env'

interface Failed {
  message: string
}

/** Why it said no, in its own words. */
async function refusal(reply: Response): Promise<string> {
  const said = (await reply.json().catch(() => undefined)) as
    { error?: { message?: string } } | undefined
  return said?.error?.message ?? `The engine answered ${reply.status}.`
}

function asResponse(reply: Response): http.IncomingMessage {
  return Object.assign(Readable.fromWeb(reply.body as WebStream), {
    headers: { 'content-type': reply.headers.get('content-type') ?? '' },
    statusCode: reply.status
  }) as unknown as http.IncomingMessage
}

/** With `canMove` a failure is handed back instead of answered, for the next engine to do the work. */
export async function runWhole(
  request: Record<string, unknown> & { model: string; input: Record<string, unknown> },
  res: http.ServerResponse,
  { canMove }: { canMove: boolean }
): Promise<Failed | undefined> {
  const log = new AIRequestHandle({
    modality: 'text',
    source: 'API',
    model: request.model,
    request: request.input
  })
  // A client that leaves stops the work too.
  const left = new AbortController()
  res.once('close', () => left.abort())
  let reply: Response
  try {
    const { url, key } = await ogaiAddress()
    reply = await fetch(`${url}/v1/run`, {
      method: 'POST',
      signal: left.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(request)
    })
  } catch (error) {
    log.finish(undefined, error, left.signal.aborted)
    const message = `The engine did not answer: ${(error as Error).message}`
    if (canMove && !left.signal.aborted) return { message }
    if (!res.destroyed) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message, type: 'engine_unavailable' } }))
    }
    return undefined
  }
  if (canMove && !reply.ok) {
    const message = await refusal(reply)
    log.finish(undefined, new Error(message))
    return { message }
  }
  const ran = [...reply.headers].filter(([name]) => name.startsWith('x-ogai-'))
  log.update({
    backend: reply.headers.get('x-ogai-ran-device') ?? undefined,
    metrics: { build: engineBuild(ogaiEngineDir() ?? '') }
  })
  res.writeHead(reply.status, {
    'Content-Type': reply.headers.get('content-type') ?? 'application/json',
    'Cache-Control': 'no-cache',
    ...Object.fromEntries(ran)
  })
  const words = asResponse(reply)
  observeAIResponse(words, res, log)
  // Either side can hang up mid-reply; the other is closed with it.
  await pipeline(words, res).catch(() => undefined)
  return undefined
}
