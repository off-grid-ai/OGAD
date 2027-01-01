// Other programs' requests to a model on this computer, passed to OGAI-E with the reply as it comes. This app says which
// of its models answers, waits while that model is on its way, and records what came; where it runs is OGAI-E's.
import type http from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebStream } from 'node:stream/web'
import { renamedReply } from 'ogai-e'
import type { AIRequestHandle } from '../ai-request-log'
import { observeAIResponse } from '../ai-request-log-http'
import { retryWithDeadline } from '../lib/retry'
import { llm } from '../llm'
import { ogai } from '../ogai'
import { endStreamWithError, type EarlyStream } from './early-stream'
import { errBody } from './errors'
import { safeProxyResponse } from './proxy-response'
import type { Release } from './upstream-limiter'

export const CHAT_ROUTE = '/v1/chat/completions'
const LOADING_AGAIN_MS = 500

/** A model in OGAI-E's memory. */
export interface LocalModel {
  /** What OGAI-E calls it. */
  model: string
  /** What our API calls it, when that is something else. */
  id?: string
  /** The chip it runs on, as the app names it. */
  backend?: string
}

interface Asked {
  /** With the query the client sent. */
  path: string
  method?: string
  body?: Record<string, unknown> | unknown[]
}

export interface Waiting {
  /** Keep trying until then while the model is on its way. Left out, one try is all it gets. */
  until?: number
  /** Give up once the model has been silent this long. */
  quietMs?: number
}

/** The model asked for, or whichever chat model is loaded right now: it can change between two tries. */
async function answering(target: LocalModel | undefined): Promise<LocalModel> {
  const at = target ?? (await llm.loadedAt())
  if (!at?.model) throw new Error('No chat model is loaded.')
  return { model: at.model, id: at.id }
}

/** The model is named in the body, or in the address when the body has no room for a name. The rest stays as it came. */
function named(
  { path, method = 'POST', body }: Asked,
  model: string
): { path: string; method: string; body?: string } {
  if (body && !Array.isArray(body))
    return { path, method, body: JSON.stringify({ ...body, model }) }
  const [route, query] = path.split('?')
  const asked = new URLSearchParams(query)
  asked.set('model', model)
  return { path: `${route}?${asked}`, method, ...(body ? { body: JSON.stringify(body) } : {}) }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A reply whose whole text was read, ready to be read again. */
const again = (text: string, { status, headers }: Response): Response =>
  new Response(text, { status, headers })

/** Ask the model, and wait for one that is still loading or coming back. */
async function ask(
  request: Asked,
  target: LocalModel | undefined,
  { until = 0, quietMs, signal }: Waiting & { signal?: AbortSignal }
): Promise<{ reply: Response; at: LocalModel }> {
  const attempt = async (): Promise<{ reply: Response; at: LocalModel }> => {
    for (;;) {
      const at = await answering(target)
      const { path, ...sent } = named(request, at.model)
      const reply = await (
        await ogai()
      ).pass(path, {
        ...sent,
        ...(quietMs === undefined ? {} : { timeoutMs: quietMs }),
        signal
      })
      if (reply.status !== 503) return { reply, at }
      const text = await reply.text()
      if (!request.body || !text.includes('Loading model')) return { reply: again(text, reply), at }
      await wait(LOADING_AGAIN_MS)
      signal?.throwIfAborted()
    }
  }
  return retryWithDeadline(attempt, { deadlineMs: until, isTransient: () => !signal?.aborted })
}

/** A fetched reply, as Node's own kind. */
export function asResponse(reply: Response): http.IncomingMessage {
  const body = reply.body ? Readable.fromWeb(reply.body as WebStream) : Readable.from([])
  return Object.assign(body, {
    headers: Object.fromEntries(reply.headers),
    statusCode: reply.status
  }) as unknown as http.IncomingMessage
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return errBody(text.slice(0, 500) || 'The model server failed.', 'upstream_error')
  }
}

export interface PassOn extends Waiting, Asked {
  /** Left out, the loaded chat model answers. */
  target?: LocalModel
  activity?: AIRequestHandle
  /** One of many streams at once: the log keeps the reply in parts until it ends. */
  manyAtOnce?: boolean
  /** Its turn, ended once the model has let go of the request. */
  release?: Release
  /** A stream that already answered: it is kept alive until the model answers. */
  early?: EarlyStream | null
}

/** Pass a request on and its reply back. A client that leaves stops the work. */
export async function passOn(res: http.ServerResponse, request: PassOn): Promise<void> {
  const { activity, early, release, manyAtOnce = false } = request
  const left = new AbortController()
  const onClose = (): void => {
    if (!res.writableFinished) left.abort()
  }
  res.once('close', onClose)
  // The request log, the turn, the early stream and the pipeline each listen for the client leaving.
  if (manyAtOnce) res.setMaxListeners(20)
  try {
    if (res.destroyed) return void activity?.finish(undefined, undefined, true)
    const { reply, at } = await ask(request, request.target, { ...request, signal: left.signal })
    early?.stop()
    if (res.headersSent && !reply.ok) {
      const text = await reply.text()
      activity?.finish(undefined, new Error(text.slice(0, 200)))
      return endStreamWithError(res, parsed(text))
    }
    const words = asResponse(reply)
    const { statusCode, headers } = safeProxyResponse(words.statusCode, words.headers)
    const named = at.id && at.id !== at.model ? renamedReply(at.model, at.id) : undefined
    if (named) delete headers['content-length']
    if (!res.headersSent) res.writeHead(statusCode, headers)
    if (String(headers['content-type']).includes('text/event-stream')) res.flushHeaders()
    observeAIResponse(words, res, activity, { deferred: manyAtOnce })
    // Either side can hang up in the middle; the other is closed with it.
    await (named ? pipeline(words, named, res) : pipeline(words, res)).catch(() => {})
  } catch {
    early?.stop()
    activity?.finish(undefined, new Error('Local model not ready'), left.signal.aborted)
    if (res.destroyed) return
    const notReady = errBody('Local model not ready (llama-server unavailable).', 'upstream_error')
    if (res.headersSent) return endStreamWithError(res, notReady)
    res.writeHead(502, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(notReady))
  } finally {
    res.off('close', onClose)
    release?.()
  }
}

/** A whole chat reply, for a request that is answered later. */
export async function chatReply(
  body: Record<string, unknown>,
  until: number,
  target?: LocalModel
): Promise<unknown> {
  const fail = (message: string, status: number): Error =>
    Object.assign(new Error(message), { status })
  const asked = { path: CHAT_ROUTE, body: { ...body, stream: false } }
  const { reply, at } = await ask(asked, target, { until }).catch(() => {
    throw fail('Local model not ready (llama-server unavailable).', 502)
  })
  const said = (await reply.json()) as { model?: string; error?: { message?: string } }
  if (!reply.ok) throw fail(said.error?.message ?? 'upstream error', reply.status)
  return at.id && said.model === at.model ? { ...said, model: at.id } : said
}

/** What the engine that holds the chat model says of it. Null when no model is loaded, or it does not say. */
export async function askLoadedModel(path: string): Promise<Record<string, unknown> | null> {
  if (!llm.llamaModelLoaded()) return null
  try {
    const { reply } = await ask({ path, method: 'GET' }, undefined, {})
    return reply.ok ? ((await reply.json()) as Record<string, unknown>) : null
  } catch {
    return null
  }
}
