import type http from 'node:http'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebStream } from 'node:stream/web'
import {
  engineRanOn,
  hostedEngine,
  lemonadeDevice,
  reportedDevice,
  type EngineRanOn,
  type EngineType,
  type LemonadeSystemInfo,
  type RouteStep
} from '@offgrid/models'
import type { AIRequestHandle } from '../ai-request-log'
import { observeAIResponse } from '../ai-request-log-http'
import { apiBuild } from '../runtime-env'
import { pinMissed, type EnginePin } from './engine-pin'

/** Lemonade (a second desktop host, run offline on our own engine builds): where to reach it. */
export interface LemonadeHost {
  url: string
  /** Its LEMONADE_API_KEY, when it is locked. */
  key?: string
  /** Started by the app from its own engine folder: the models it serves, each with its main file. Only
   *  then may it lead, with the app's engines as its fallback. */
  ours?: Readonly<Record<string, string>>
  /** Which of its engines each of those models belongs to. */
  recipes?: Readonly<Record<string, string>>
}

/** Why the API did not do the work; nothing has been answered yet, so the next engine can. */
export interface NotDone {
  status: number
  message: string
  type: string
}

/** A pooled connection Lemonade had already closed: the request never reached it, so sending it again is safe. */
export function staleConnection(error: unknown): boolean {
  const code = (error as { cause?: { code?: string } }).cause?.code
  return code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'EPIPE'
}

/** Ask Lemonade. fetch keeps connections open between requests and never sends a POST again by itself, so a
 *  connection Lemonade closed in the meantime is retried once on a new one, before any reply has come. */
async function ask(host: LemonadeHost, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  if (host.key) headers.set('authorization', `Bearer ${host.key}`)
  try {
    return await fetch(`${host.url}${path}`, { ...init, headers })
  } catch (error) {
    if (!staleConnection(error) || init.signal?.aborted) throw error
    return fetch(`${host.url}${path}`, { ...init, headers })
  }
}

/** A finished clip's bytes. A client never holds a locked Lemonade's key, so the app fetches it. */
export async function sendLemonadeVideo(
  host: LemonadeHost,
  id: string,
  res: http.ServerResponse
): Promise<void> {
  const clip = await ask(host, `${LEMONADE_ROUTES.video}/${id}/content`).catch(() => undefined)
  if (!clip?.ok || !clip.body) {
    const message = clip ? `No finished video ${id}.` : 'Lemonade did not answer.'
    send(res, clip ? 404 : 502, { error: { message, type: 'invalid_request_error' } })
    return
  }
  res.writeHead(200, { 'Content-Type': clip.headers.get('content-type') ?? 'video/webm' })
  await pipeline(Readable.fromWeb(clip.body as WebStream), res).catch(() => undefined)
}

/** Lemonade's OpenAI-style route for each type it serves through /v1/run. */
const LEMONADE_ROUTES: Partial<Record<EngineType, string>> = {
  chat: '/api/v1/chat/completions',
  embed: '/api/v1/embeddings',
  rerank: '/api/v1/rerank',
  image: '/api/v1/images/generations',
  stt: '/api/v1/audio/transcriptions',
  tts: '/api/v1/audio/speech',
  video: '/api/v1/videos'
}

const VIDEO_POLL_MS = 1_000

/** A request body ready to send: JSON, or the multipart form a transcription needs. */
export interface LemonadeBody {
  body: string | Uint8Array<ArrayBuffer>
  contentType: string
  /** Lemonade's route, when it is not the type's own. */
  route?: string
  /** What the app itself changed, added to a successful JSON reply. */
  notes?: Record<string, unknown>
  /** A transcription asked of Lemonade as verbose_json: the reply the caller asked for instead. */
  sttReply?: 'json' | 'text'
}

/** Lemonade's Whisper skips timestamps for json and text and then drops words that cross its 30 s
 *  windows, so a transcription is always asked as verbose_json and answered in the asked format. */
export function wholeTranscriptFormat(asked: unknown): {
  response_format?: string
  sttReply?: 'json' | 'text'
} {
  if (asked === undefined || asked === null || asked === '' || asked === 'json')
    return { response_format: 'verbose_json', sttReply: 'json' }
  if (asked === 'text') return { response_format: 'verbose_json', sttReply: 'text' }
  return {}
}

/** Lemonade answers a video with a job; wait for it, then return the finished job with a link to the clip. */
async function finishedVideo(
  host: LemonadeHost,
  submitted: Response,
  appHost: string | undefined
): Promise<Response> {
  if (!submitted.ok) return submitted
  const { id } = (await submitted.json()) as { id: string }
  const path = `${LEMONADE_ROUTES.video}/${id}`
  const url = host.key ? `http://${appHost}/v1/run/videos/${id}` : `${host.url}${path}`
  for (;;) {
    const res = await ask(host, path)
    if (!res.ok) return res
    const job = (await res.json()) as { status?: string }
    if (job.status !== 'queued' && job.status !== 'running') {
      const done = job.status === 'completed'
      return Response.json(
        { object: 'video', ...job, ...(done ? { url: `${url}/content` } : {}) },
        { status: done ? 200 : 500 }
      )
    }
    await new Promise((resolve) => setTimeout(resolve, VIDEO_POLL_MS))
  }
}

/** What our own Lemonade runs is fixed from its start, so each start is asked once. */
const ownInfo = new WeakMap<LemonadeHost, LemonadeSystemInfo>()

/** Lemonade's own probe of what it can run here; undefined when it is not running. */
export async function lemonadeInfo(host: LemonadeHost): Promise<LemonadeSystemInfo | undefined> {
  const known = ownInfo.get(host)
  if (known) return known
  const info = await probeInfo(host)
  if (info && host.ours) ownInfo.set(host, info)
  return info
}

async function probeInfo(host: LemonadeHost): Promise<LemonadeSystemInfo | undefined> {
  try {
    const res = await ask(host, '/api/v1/system-info')
    if (!res.ok) return undefined
    const info = (await res.json()) as LemonadeSystemInfo
    // Its config decides which backend a recipe really runs on; without it every installed one looks usable.
    const config = await ask(host, '/internal/config').then(
      (r) => (r.ok ? (r.json() as Promise<Record<string, unknown>>) : undefined),
      () => undefined
    )
    return config ? { ...info, config } : info
  } catch {
    return undefined
  }
}

interface LoadedModel {
  model_name?: string
  recipe?: string
  recipe_options?: Record<string, unknown>
  /** Counted by the engine from the work it did (our build of Lemonade), e.g. device "Vulkan0". */
  ran_on?: { device?: string; ops?: Record<string, number> }
}

/**
 * The backend `model` ran on: the engine's own count when it keeps one, else the backend Lemonade was
 * told to load it on (e.g. llamacpp_backend: "cuda"), which is all that Lemonade's own builds report.
 */
async function loadedBackend(host: LemonadeHost, model: string): Promise<string | undefined> {
  try {
    const res = await ask(host, '/api/v1/health')
    const health = (await res.json()) as { all_models_loaded?: LoadedModel[] }
    const loaded = health.all_models_loaded?.find((entry) => entry.model_name === model)
    const backend = loaded?.recipe && loaded.recipe_options?.[`${loaded.recipe}_backend`]
    // Speech on the Neural Engine is shared by design: it listens there and writes on the GPU, which
    // counts more steps. It ran there when the Neural Engine did its part.
    const neural = Object.keys(loaded?.ran_on?.ops ?? {}).find(
      (chip) => reportedDevice(chip) === 'ane'
    )
    if (backend === 'ane' && neural) return neural
    const chip = loaded?.ran_on?.device
    // LiteRT names its chip only "LiteRT-gpu" or "LiteRT-cpu". Its GPU is named as the engine list names
    // it, from the host's own OS: the host may be another machine than this one.
    if (chip?.startsWith('LiteRT-')) {
      const onMac = /mac/i.test((await lemonadeInfo(host))?.['OS Version'] ?? '')
      return lemonadeDevice(chip.slice('LiteRT-'.length), onMac)
    }
    if (chip) return chip
    return typeof backend === 'string' ? backend : undefined
  } catch {
    return undefined
  }
}

/** Where a reply without a JSON body ran, once the engine has said so; nothing is claimed before that. */
export function ranHeaders(ran: EngineRanOn): Record<string, string> {
  if (ran.device === 'unknown') return {}
  const moved = ran.fallback_from[0]
  return {
    'x-ogai-ran-runtime': ran.runtime,
    'x-ogai-ran-device': ran.device,
    ...(ran.build ? { 'x-ogai-ran-build': ran.build } : {}),
    ...(moved
      ? {
          'x-ogai-fallback-from': `${moved.runtime}/${moved.device}`,
          'x-ogai-fallback-reason': headerText(moved.reason)
        }
      : {})
  }
}

/** A reason as a header value: printable ASCII only, so any HTTP stack carries it. */
function headerText(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?')
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** What the API answered, and the backend its engine says did the work. */
export interface EngineReply {
  body: Buffer
  backend: string
}

/** One finished answer for the app's own screens; throws with the API's own reason when there is none. */
export async function askEngine(
  host: LemonadeHost,
  type: EngineType,
  model: string,
  request: LemonadeBody,
  signal?: AbortSignal
): Promise<EngineReply> {
  const reply = await ask(host, request.route ?? LEMONADE_ROUTES[type]!, {
    method: 'POST',
    headers: { 'content-type': request.contentType },
    body: request.body,
    signal
  })
  if (!reply.ok) throw new Error(await refusal(reply))
  const body = Buffer.from(await reply.arrayBuffer())
  return { body, backend: (await loadedBackend(host, model)) ?? 'Unknown' }
}

/** Why Lemonade refused, in its own words. */
async function refusal(reply: Response): Promise<string> {
  const said = (await reply.json().catch(() => undefined)) as
    { error?: { message?: string } } | undefined
  return said?.error?.message ?? `Lemonade answered ${reply.status}.`
}

/** A reply as the request log keeps it: pictures as pictures, not as one long word. */
function loggedReply(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.data)) return body
  const data = (body.data as { b64_json?: unknown }[]).map((item) =>
    typeof item.b64_json === 'string'
      ? { ...item, b64_json: `data:image/png;base64,${item.b64_json}` }
      : item
  )
  return { ...body, data }
}

/** How to load a model on the chip a request was planned for, for the engines that run on more than one:
 *  LiteRT, and speech on a Mac. Every other engine here has one chip, set at start. */
function chipOption(
  recipe: string | undefined,
  device: string
): Record<string, string> | undefined {
  if (recipe === 'litert') return { litert_backend: device === 'cpu' ? 'cpu' : 'gpu' }
  if (recipe === 'whispercpp' && (device === 'ane' || device === 'metal'))
    return { whispercpp_backend: device }
  return undefined
}

/** Put a model on the chip this request was planned for. Nothing is reloaded when it is there already. */
async function placeModel(
  host: LemonadeHost,
  model: string,
  { device }: RouteStep,
  signal: AbortSignal
): Promise<Response | undefined> {
  const chip = chipOption(host.recipes?.[model], device)
  if (!chip) return undefined
  return ask(host, '/api/v1/load', {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model_name: model, ...chip })
  })
}

interface LemonadeRun {
  pin?: EnginePin
  /** Another engine can take over: a failure is handed back, not answered. */
  canMove?: boolean
  /** The request's own record in the app's request log. */
  log?: AIRequestHandle
}

/**
 * Run one planned step on Lemonade and say where it ran, from Lemonade's own health report. A pinned request
 * that Lemonade put on another device is refused, as on our own engines. With `canMove` a failure is handed
 * back instead of answered, for the next engine to do the work.
 */
const DONE = Buffer.from('data: [DONE]')

/** How many bytes at the end of `bytes` could begin a `data: [DONE]` line still to come. */
function startOfDone(bytes: Buffer): number {
  for (let length = Math.min(bytes.length, DONE.length - 1); length > 0; length--) {
    const start = bytes.length - length
    const atLineStart = start === 0 || bytes[start - 1] === 0x0a
    if (atLineStart && DONE.subarray(0, length).equals(bytes.subarray(start))) return length
  }
  return 0
}

/** Passes a streamed reply on unchanged, with one last frame carrying `ran_on` just before its
 *  `data: [DONE]` line (or at its end, when it has none). The line may arrive split across chunks. */
export function withRanOnFrame(ranOn: EngineRanOn): Transform {
  let carry = Buffer.alloc(0)
  let closing: Buffer | undefined
  const frame = (): Buffer =>
    Buffer.from(
      `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [], ran_on: ranOn })}\n\n`
    )
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (closing) {
        closing = Buffer.concat([closing, chunk])
        return done()
      }
      const bytes = Buffer.concat([carry, chunk])
      const at = bytes.indexOf(DONE)
      if (at >= 0 && (at === 0 || bytes[at - 1] === 0x0a)) {
        closing = bytes.subarray(at)
        carry = Buffer.alloc(0)
        return done(null, bytes.subarray(0, at))
      }
      // Hold back only a tail that could be the start of the [DONE] line, so every word passes on at once.
      const keep = startOfDone(bytes)
      carry = bytes.subarray(bytes.length - keep)
      done(null, bytes.subarray(0, bytes.length - keep))
    },
    flush(done) {
      done(null, closing ? Buffer.concat([frame(), closing]) : Buffer.concat([carry, frame()]))
    }
  })
}

export async function runOnLemonade(
  host: LemonadeHost,
  step: RouteStep,
  type: EngineType,
  model: string,
  request: LemonadeBody,
  res: http.ServerResponse,
  { pin = 'none', canMove = false, log }: LemonadeRun = {}
): Promise<NotDone | undefined> {
  const route = LEMONADE_ROUTES[type]
  if (!route) {
    send(res, 501, {
      error: {
        message: `Lemonade does not serve ${type} through /v1/run yet.`,
        type: 'invalid_request_error'
      }
    })
    return undefined
  }
  // A client that leaves stops the work on Lemonade too.
  const left = new AbortController()
  res.once('close', () => left.abort())
  let upstream: Response
  try {
    const placed = await placeModel(host, model, step, left.signal)
    upstream =
      placed && !placed.ok
        ? placed
        : await ask(host, route, {
            method: 'POST',
            signal: left.signal,
            headers: { 'content-type': request.contentType },
            body: request.body
          })
    if (type === 'video') upstream = await finishedVideo(host, upstream, res.req.headers.host)
  } catch (error) {
    const type = 'engine_unavailable'
    // fetch says only "fetch failed"; the socket's own error (reset, refused, closed) is in its cause.
    const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause
    const why = cause?.code ?? cause?.message
    const message = `Lemonade did not answer: ${(error as Error).message}${why ? ` (${why})` : ''}`
    log?.finish(undefined, error, left.signal.aborted)
    if (canMove && !left.signal.aborted) return { status: 502, message, type }
    send(res, 502, { error: { message, type } })
    return undefined
  }
  if (canMove && !upstream.ok) {
    const message = await refusal(upstream)
    log?.finish(undefined, new Error(message))
    return { status: upstream.status, message, type: 'refused' }
  }
  const contentType = upstream.headers.get('content-type') ?? ''
  const live = upstream.ok && upstream.body && contentType.startsWith('text/event-stream')
  // A live reply is passed on as it comes; the model is loaded by its first byte, so its device is known.
  const reply = live ? undefined : Buffer.from(await upstream.arrayBuffer())
  const backend = await loadedBackend(host, model)
  // Lemonade is the host; the engine is what it ran (MLX for an MLX model).
  const engine = hostedEngine(step)
  const ranOn: EngineRanOn = engineRanOn(
    { runtime: engine, device: step.device },
    backend,
    undefined,
    engine,
    undefined,
    host.ours ? apiBuild() : undefined
  )
  if (backend) log?.update({ backend, metrics: { engine: 'lemonade' } })
  if (upstream.ok && pinMissed(pin, ranOn)) {
    left.abort()
    const message = `Pinned to Lemonade on ${step.device}, but Lemonade ran it on ${ranOn.device}.`
    log?.finish(undefined, new Error(message))
    send(res, 409, { error: { message, type: 'engine_pin_not_met' }, ran_on: ranOn })
    return undefined
  }
  if (!reply) {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      ...ranHeaders(ranOn)
    })
    const words = Object.assign(Readable.fromWeb(upstream.body as WebStream), {
      headers: { 'content-type': contentType },
      statusCode: 200
    })
    observeAIResponse(words as unknown as http.IncomingMessage, res, log)
    // Either side can hang up mid-reply; the other is closed with it. A streamed reply's body says where it
    // ran too, in a last frame before [DONE], as the app's own engine's streamed replies do.
    const passed =
      type === 'chat' ? pipeline(words, withRanOnFrame(ranOn), res) : pipeline(words, res)
    await passed.catch(() => undefined)
    return undefined
  }
  if (upstream.ok && contentType.startsWith('audio/')) {
    const type = contentType.split(';')[0]
    log?.finish({ audio: `data:${type};base64,${reply.toString('base64')}` })
    // Audio has no JSON body to carry the record: the same headers our own voice replies use.
    res.writeHead(200, { 'Content-Type': contentType, ...ranHeaders(ranOn) })
    res.end(reply)
    return undefined
  }
  let body: Record<string, unknown>
  try {
    body = JSON.parse(reply.toString('utf8')) as Record<string, unknown>
  } catch {
    body = { raw: reply.toString('utf8') }
  }
  // Whisper puts each segment on its own line; our own reply is one line.
  if (type === 'stt' && typeof body.text === 'string')
    body.text = body.text.replace(/\s+/g, ' ').trim()
  if (upstream.ok && type === 'stt' && request.sttReply && typeof body.text === 'string') {
    log?.finish(loggedReply({ text: body.text }))
    if (request.sttReply === 'text') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...ranHeaders(ranOn) })
      res.end(body.text)
    } else send(res, 200, { text: body.text, ran_on: ranOn })
    return undefined
  }
  log?.finish(loggedReply(body), upstream.ok ? undefined : new Error(`HTTP ${upstream.status}`))
  send(res, upstream.status, { ...body, ...(upstream.ok ? request.notes : {}), ran_on: ranOn })
  return undefined
}
