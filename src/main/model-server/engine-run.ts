import type http from 'node:http'
import { FALLBACK_HEADER } from './early-stream'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import {
  ENGINE_TYPES,
  planRoute,
  readChipFamily,
  missedChip,
  missedEngine,
  type BackendFacts,
  type BackendModality,
  type BackendPreference,
  type EngineDevice,
  type EngineModel,
  type EngineRequest,
  type EngineType,
  type ProviderPrefs,
  type RouteStep,
  DESKTOP_ENGINE_TYPES as DESKTOP_TYPES,
  backendPreferenceFor as preferenceFor,
  desktopEngines,
  lemonadeEngines,
  mergeHosts,
  ownEnginesFirst,
  type HostEngines,
  isDesktopEngineType as isDesktopType,
  reportedDevice,
  engineRanOn,
  type EngineRanOn,
  type LemonadeSystemInfo,
  unsizedModel,
  type DesktopEngineType as DesktopType
} from '@offgrid/models'
import { cannotRun } from 'ogai-e'

import type { ChatCopies } from './chat-copies'
import { pinAllows, pinMissed, pinOf, type EnginePin } from './engine-pin'
import { ranHeaders } from './ran-headers'
import type { OgaiRequest } from './ogai-only'
import type { runWhole } from './run-whole'
import type { EnginesReport } from '../../shared/engines-report'

/** The model in every format this machine's engines read for the type. */
function desktopModel(type: DesktopType, id: string, engines: HostEngines): EngineModel {
  const own = unsizedModel(type, id, DESKTOP_TYPES[type].format)
  const formats = engines.capabilities
    .filter((c) => c.types.includes(type))
    .flatMap((c) => [...c.formats])
  const others = [...new Set(formats)].filter((format) => format !== DESKTOP_TYPES[type].format)
  return { ...own, files: [...own.files, ...others.map((format) => ({ format, bytes: 0 }))] }
}

type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rid: string
) => Promise<void> | void

/** One request's record of where it ran, filled by the request log when the work finishes. */
export interface RanOnRecord {
  backend?: string
  model?: string
  /** The engine by name, when the path logs it (tts: onnxruntime or executorch). */
  engine?: string
  /** Why an earlier engine did not do the work, when another one of the same kind took over. */
  takeover?: string
  /** Which installed engine did the work. */
  build?: string
}

/** Steps each chip has done since this engine process started. */
export interface ChatSteps {
  engine?: number
  steps: Record<string, number>
}

export interface EngineRunDeps {
  facts: () => Promise<BackendFacts>
  /** The existing gateway handler for each type; /v1/run only routes and reports. Video is a job (below). */
  handlers: Record<Exclude<DesktopType, 'video'>, Handler>
  /** A gateway route registered in process (Pro's /v1/videos): its JSON reply, or null when none answers. */
  gatewayJson: (
    method: 'GET' | 'POST',
    url: string,
    body?: Record<string, unknown>
  ) => Promise<{ status: number; body: unknown } | null>
  /** The backend the loaded chat server runs on, when one is loaded. */
  chatBackend: () => string | undefined
  readJson: (req: http.IncomingMessage) => Promise<Record<string, unknown>>
  /** Runs fn so the request log appends what ran to `sink`. */
  captureRanOn: <T>(sink: RanOnRecord[], fn: () => T) => T
  /** The person's backend setting for a modality ('auto' or a device). */
  userPreference: (modality: BackendModality) => BackendPreference
  /** Runs fn with one modality's backend setting replaced for this request only. */
  withPreference: <T>(modality: BackendModality, preference: BackendPreference, fn: () => T) => T
  /** Steps each chip has done for the chat model since it started, as the engine counts them. */
  chatSteps?: () => Promise<ChatSteps | undefined>
  /** Which copy of a chat model runs, when it is here in more forms than a GGUF. */
  chatCopies?: (model: string) => Promise<ChatCopies>
  /** Passes a chat to OGAI-E whole, for a model the app's own chat does not run. */
  runWhole?: typeof runWhole
  /** Does a kind of work the app has no handler for, whole, on OGAI-E. */
  runOnOgai: (request: OgaiRequest, res: http.ServerResponse) => Promise<void>
  /** The same steps the app's own chat takes first: web pictures, message order, the thinking switch. */
  prepareChat: (chat: Record<string, unknown>, model: string) => Promise<void>
  /** The engines beside the core ones, for the engine report. */
  extraEngines?: () => Promise<LemonadeSystemInfo>
}

export type RanOn = EngineRanOn

/** What each chip did between two counts; an engine started in between has only its own to show. */
function stepsBetween(before?: ChatSteps, after?: ChatSteps): Record<string, number> | undefined {
  const earlier = before && before.engine === after?.engine ? before.steps : {}
  const done = Object.entries(after?.steps ?? {})
    .map(([chip, steps]) => [chip, steps - (earlier[chip] ?? 0)] as const)
    .filter(([, steps]) => steps > 0)
  return done.length > 0 ? Object.fromEntries(done) : undefined
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

function error(
  res: http.ServerResponse,
  status: number,
  message: string,
  extra: Record<string, unknown> = {}
): void {
  send(res, status, { error: { message, type: 'invalid_request_error', ...extra } })
}

const VIDEO_POLL_MS = 1_000

const PRO_VIDEO = 'Video needs Off Grid AI Pro.'

function proVideoOnly(res: http.ServerResponse): void {
  error(res, 402, PRO_VIDEO, { type: 'pro_required' })
}

/**
 * Video through /v1/run: submit to the Pro video API, wait for the job to finish, then answer with
 * its Video object, so where it ran is what the finished job reported (never the plan alone).
 */
async function runVideoJob(
  deps: Pick<EngineRunDeps, 'gatewayJson'>,
  payload: Record<string, unknown>,
  res: http.ServerResponse
): Promise<void> {
  const submitted = await deps.gatewayJson('POST', '/v1/videos', payload)
  if (!submitted) return proVideoOnly(res)
  const id = (submitted.body as { id?: unknown }).id
  if (submitted.status >= 400 || typeof id !== 'string')
    return send(res, submitted.status, submitted.body)
  let current: { status: number; body: unknown } | null = submitted
  const status = (): string => String((current?.body as { status?: unknown }).status)
  while (status() !== 'completed' && status() !== 'failed') {
    await new Promise((resolve) => setTimeout(resolve, VIDEO_POLL_MS))
    current = await deps.gatewayJson('GET', `/v1/videos/${id}`)
    if (!current) return error(res, 500, `Video job ${id} is no longer known.`)
  }
  send(res, status() === 'completed' ? 200 : 500, current.body)
}

/** The machine's engine report: every runtime and device, what is unusable and why, and each type's plan. */
export async function enginesReport(
  deps: Pick<EngineRunDeps, 'facts' | 'extraEngines'>
): Promise<EnginesReport> {
  const own = desktopEngines(await deps.facts())
  const extra = await deps.extraEngines?.()
  const engines = extra ? mergeHosts(own, lemonadeEngines(extra)) : own
  const plans = Object.fromEntries(
    (Object.keys(DESKTOP_TYPES) as DesktopType[]).map((type) => {
      const plan = planRoute(ownEnginesFirst({ type, model: '', input: {} }, own), {
        ...engines,
        model: desktopModel(type, '', engines)
      })
      return [
        type,
        {
          steps: plan.steps.map(({ runtime, device, rank, source }) => ({
            runtime,
            device,
            rank,
            source
          })),
          rejected: plan.rejected
        }
      ]
    })
  )
  return {
    object: 'engines',
    device_class: engines.inventory.deviceClass,
    devices: engines.inventory.devices,
    runtimes: engines.capabilities,
    unavailable: engines.unavailable,
    plans
  }
}

/** GET /v1/engines: the engine report over HTTP. */
export async function handleEngines(res: http.ServerResponse, deps: EngineRunDeps): Promise<void> {
  send(res, 200, await enginesReport(deps))
}

function multipartBody(
  input: Record<string, unknown>
): { body: Buffer; contentType: string } | string {
  const audio =
    typeof input.audio === 'string' ? input.audio : typeof input.file === 'string' ? input.file : ''
  if (!audio) return 'stt needs input.audio: a data URL or base64 audio.'
  const comma = audio.startsWith('data:') ? audio.indexOf(',') : -1
  const data = Buffer.from(comma >= 0 ? audio.slice(comma + 1) : audio, 'base64')
  const filename = typeof input.filename === 'string' ? input.filename : 'audio.wav'
  const boundary = `ogai-${randomUUID()}`
  const parts: Buffer[] = []
  for (const [key, value] of Object.entries(input)) {
    if (['audio', 'file', 'filename'].includes(key) || value === undefined || value === null)
      continue
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(value)}\r\n`
      )
    )
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`)
  )
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` }
}

/** The gateway route each type's handler serves; the chat path forwards its URL to llama-server as is. */
const ROUTES: Record<Exclude<DesktopType, 'video'>, string> = {
  chat: '/v1/chat/completions',
  embed: '/v1/embeddings',
  rerank: '/v1/rerank',
  image: '/v1/images',
  stt: '/v1/audio/transcriptions',
  tts: '/v1/audio/speech'
}

/** The existing handlers read their own body; give them one built from the /v1/run input. */
function innerRequest(
  url: string,
  outer: http.IncomingMessage,
  body: Buffer,
  contentType: string
): http.IncomingMessage {
  const inner = Readable.from([body]) as unknown as http.IncomingMessage
  Object.assign(inner, {
    method: 'POST',
    url,
    headers: {
      ...outer.headers,
      'content-type': contentType,
      'content-length': String(body.length)
    },
    socket: outer.socket
  })
  return inner
}

function ranOnFor(step: RouteStep, records: RanOnRecord[]): RanOn {
  const last = records.at(-1)
  return engineRanOn(step, last?.backend, undefined, last?.engine, last?.takeover, last?.build)
}

/**
 * JSON replies get a `ran_on` field, and a streamed chat gets it in a last frame before [DONE]; binary
 * replies get the plan in headers (what ran is then in the request log). A pinned request that ran somewhere else becomes a 409, never a quiet answer.
 */
function pinMoved(step: RouteStep, ran: RanOn): Record<string, unknown> {
  return {
    error: {
      message: `Pinned to ${step.runtime} on ${step.device}, but it ran on ${ran.runtime} on ${ran.device}.`,
      type: 'engine_pin_not_met'
    }
  }
}

/** Where a stream's closing line starts in `bytes`, or -1. A reply that quotes it has it mid-line. */
function closingLineAt(bytes: Buffer): number {
  const line = 'data: [DONE]'
  if (bytes.indexOf(line) === 0) return 0
  const after = bytes.indexOf(`\n${line}`)
  return after < 0 ? -1 : after + 1
}

function reportingResponse(
  res: http.ServerResponse,
  pin: EnginePin,
  step: RouteStep,
  ranOn: () => RanOn,
  /** Asked once the work is done: how many steps each chip did, for a model shared between chips. */
  steps?: () => Promise<Record<string, number> | undefined>
): http.ServerResponse {
  const writeHead = res.writeHead.bind(res) as (
    status: number,
    headers?: http.OutgoingHttpHeaders
  ) => http.ServerResponse
  const write = res.write.bind(res) as (chunk: unknown, ...rest: unknown[]) => boolean
  const end = res.end.bind(res) as (chunk?: unknown, ...rest: unknown[]) => http.ServerResponse
  let held: { status: number; headers: http.OutgoingHttpHeaders } | undefined
  let refused = false
  // A streamed chat's closing line waits here, so the frame that says what ran comes before it.
  let streaming = false
  let closing: Buffer | undefined
  const chunks: Buffer[] = []
  // The chat route names the model that answered when it is not the one asked for.
  const named = (ran: RanOn, ops?: Record<string, number>): Record<string, unknown> => {
    const other = res.getHeader(FALLBACK_HEADER)
    return {
      ...ran,
      ...(other ? { model: decodeURI(String(other)) } : {}),
      ...(ops ? { ops } : {})
    }
  }
  const planned = { 'x-ogai-planned-runtime': step.runtime, 'x-ogai-planned-device': step.device }
  const isJson = (headers: http.OutgoingHttpHeaders = {}): boolean =>
    Object.entries(headers).some(
      ([key, value]) =>
        key.toLowerCase() === 'content-type' && String(value).includes('application/json')
    )

  res.writeHead = ((status: number, ...rest: unknown[]) => {
    const headers = (rest.find((value) => value && typeof value === 'object') ??
      {}) as http.OutgoingHttpHeaders
    if (isJson(headers)) {
      held = { status, headers }
      return res
    }
    // Audio and streams: say where it ran when the engine has already reported it (a finished voice
    // clip has), and refuse a pin that moved, exactly as a JSON reply does.
    const ran = ranOn()
    if (pinMissed(pin, ran) && status < 400) {
      held = { status: 409, headers: { 'content-type': 'application/json' } }
      refused = true
      chunks.push(Buffer.from(JSON.stringify(pinMoved(step, ran))))
      return res
    }
    streaming =
      Boolean(steps) &&
      String(headers['Content-Type'] ?? headers['content-type']).includes('text/event-stream')
    writeHead(status, { ...headers, ...planned, ...ranHeaders(ran) })
    return res
  }) as typeof res.writeHead
  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (streaming) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      const done = closing ? 0 : closingLineAt(bytes)
      if (done < 0) return write(chunk, ...rest)
      closing = Buffer.concat([closing ?? Buffer.alloc(0), bytes.subarray(done)])
      return done === 0 || write(bytes.subarray(0, done))
    }
    if (!held) return write(chunk, ...rest)
    if (refused) return true
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    return true
  }) as typeof res.write
  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (streaming && steps) {
      if (chunk !== undefined && typeof chunk !== 'function') res.write(chunk as Buffer)
      if (!closing) return end()
      const last = closing
      const finish = (ops?: Record<string, number>): http.ServerResponse => {
        const frame = { object: 'chat.completion.chunk', choices: [], ran_on: named(ranOn(), ops) }
        return end(Buffer.concat([Buffer.from(`data: ${JSON.stringify(frame)}\n\n`), last]))
      }
      void steps().then(finish, () => finish())
      return res
    }
    if (!held) return end(chunk, ...rest)
    if (!refused && chunk !== undefined && typeof chunk !== 'function')
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    const ran = ranOn()
    let status = held.status
    let body: unknown
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      body = { raw: Buffer.concat(chunks).toString('utf8') }
    }
    if (pinMissed(pin, ran) && status < 400) {
      status = 409
      body = pinMoved(step, ran)
    }
    const headers = Object.fromEntries(
      Object.entries(held.headers).filter(([key]) => key.toLowerCase() !== 'content-length')
    )
    const reply = (ops?: Record<string, number>): http.ServerResponse => {
      const out = Buffer.from(
        JSON.stringify({ ...(body as Record<string, unknown>), ran_on: named(ran, ops) })
      )
      writeHead(status, { ...headers, ...planned, 'content-length': String(out.length) })
      return end(out)
    }
    if (!steps || status >= 400) return reply()
    void steps().then(reply, () => reply())
    return res
  }) as typeof res.end
  return res
}

function providerOf(value: unknown): ProviderPrefs | undefined {
  return value && typeof value === 'object' ? (value as ProviderPrefs) : undefined
}

/** The router request from a /v1/run body. The person's backend setting leads an unpinned request, as it
 *  leads every other path; the other devices stay fallbacks. */
function engineRequest(
  type: DesktopType,
  body: Record<string, unknown>,
  setting: BackendPreference
): EngineRequest {
  const request: EngineRequest = {
    type,
    model: typeof body.model === 'string' ? body.model : '',
    ...(typeof body.engine === 'string' ? { engine: body.engine } : {}),
    ...(typeof body.device === 'string' ? { device: body.device as EngineDevice } : {}),
    ...(providerOf(body.provider) ? { provider: providerOf(body.provider) } : {}),
    input: inputOf(body)
  }
  if (
    setting !== 'auto' &&
    !request.engine &&
    !request.device &&
    !request.provider?.prefer_devices
  ) {
    request.provider = { ...request.provider, prefer_devices: [setting as EngineDevice] }
  }
  return request
}

const isEngineType = (value: unknown): value is EngineType =>
  (ENGINE_TYPES as readonly unknown[]).includes(value)

const inputOf = ({ input }: Record<string, unknown>): Record<string, unknown> =>
  input && typeof input === 'object' ? (input as Record<string, unknown>) : {}

type Moved = EngineRanOn['fallback_from'][number]

/** The app's name for its engines on the API, from when Lemonade was one of them: the type's own engine now. */
function ownEngine(request: EngineRequest, own: HostEngines): EngineRequest {
  if (request.engine !== 'lemonade') return request
  const engine = own.capabilities.find(({ types }) => types.includes(request.type))?.runtime
  return { ...request, engine }
}

/** The one engine whose models the app's own chat runs. */
const APP_CHAT = 'llama.cpp'

/** The model OGAI-E runs whole for this request: the one it names, or its faster copy when no engine is named. */
function wholeModel(
  { engine, model }: EngineRequest,
  whole: string | undefined
): string | undefined {
  if (whole === undefined || engine === APP_CHAT) return undefined
  return whole === model || !engine ? whole : undefined
}

/** Whether a request allows another engine than the one it is given to. */
function mayMove({ engine, device, provider }: EngineRequest): boolean {
  if (provider?.allow_fallbacks !== undefined) return provider.allow_fallbacks
  const word = device as string | undefined
  return !engine && (!device || word === 'gpu' || word === 'npu')
}

/** Runs it on OGAI-E. The move to name when that failed and the app's chat takes over with the GGUF copy. */
async function tryWhole(
  request: EngineRequest,
  model: string,
  { gguf }: ChatCopies,
  stream: unknown,
  res: http.ServerResponse,
  deps: EngineRunDeps
): Promise<{ done: true } | { moved: Moved }> {
  const chat = { ...request.input, model }
  // A picture that cannot be fetched stays as it was asked, so the model returns its own error.
  await deps.prepareChat(chat, model).catch(() => undefined)
  const { model: _model, ...input } = chat as Record<string, unknown>
  const canMove = gguf !== undefined && mayMove(request)
  const { engine, provider } = request
  const failed = await deps.runWhole!(
    {
      type: 'chat',
      model,
      input,
      ...(engine && engine !== 'lemonade' ? { engine } : {}),
      ...(request.device ? { device: request.device } : {}),
      // The app runs the GGUF copy itself, with the person's own settings.
      ...(gguf === undefined
        ? provider && { provider }
        : { provider: { ...provider, allow_fallbacks: false } }),
      ...(typeof stream === 'boolean' ? { stream } : {})
    },
    res,
    { canMove }
  )
  return failed
    ? { moved: { runtime: 'mlx', device: 'metal', reason: failed.message } }
    : { done: true }
}

/**
 * POST /v1/run: one OpenRouter-style request for every type. Plans the route with the shared router,
 * keeps a pin honest (a pin the machine cannot meet is refused, never swapped), then hands the input to
 * the existing handler for that type and reports where it ran.
 */
export async function handleRun(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rid: string,
  deps: EngineRunDeps
): Promise<void> {
  let body: Record<string, unknown>
  try {
    body = await deps.readJson(req)
  } catch {
    return error(res, 400, 'Invalid JSON body.')
  }
  const type = body.type
  if (!isEngineType(type)) {
    return error(res, 400, `Field "type" must be one of: ${ENGINE_TYPES.join(', ')}.`)
  }
  if (!isDesktopType(type)) {
    const { engine, device, provider } = body
    const model = typeof body.model === 'string' ? body.model : ''
    return deps.runOnOgai({ type, model, input: inputOf(body), engine, device, provider }, res)
  }
  const named = engineRequest(type, body, deps.userPreference(DESKTOP_TYPES[type].modality))
  const copies = type === 'chat' && deps.runWhole ? await deps.chatCopies?.(named.model) : undefined
  const whole = wholeModel(named, copies?.whole)
  let moved: Moved | undefined
  if (whole !== undefined && copies) {
    const tried = await tryWhole(named, whole, copies, body.stream, res, deps)
    if ('done' in tried) return
    moved = tried.moved
  }
  const engines = desktopEngines(await deps.facts())
  // An MLX folder that does not run here is asked of its GGUF copy.
  const parsed = !named.engine && copies?.gguf ? { ...named, model: copies.gguf } : named
  // "npu" or "gpu" asks for this machine's chip of that kind, and says why when the work runs elsewhere.
  const { request: asked, family } = readChipFamily(ownEngine(parsed, engines), engines)
  const request = ownEnginesFirst(asked, engines)
  const model = request.model
  const plan = planRoute(request, { ...engines, model: desktopModel(type, model, engines) })
  const step = plan.steps[0]
  if (!step) {
    return error(res, 422, cannotRun(request, plan, engines.unavailable), {
      rejected: plan.rejected,
      unavailable: engines.unavailable
    })
  }
  const pin = pinOf(plan, request)
  const pinned = pin !== 'none'
  const { modality } = DESKTOP_TYPES[type]
  const planned = moved && { runtime: moved.runtime, device: moved.device }
  const missed = family && missedChip(family, type, step, engines)
  // A request that named no device still hears of a faster engine the person can unlock (the NVIDIA speed-up
  // download, a newer driver), after any real move, so the headers still name the move first.
  const waiting = family || pinned ? undefined : missedEngine(type, step, engines)
  if (pinned && type === 'chat') {
    const loaded = reportedDevice(deps.chatBackend())
    if (loaded && !pinAllows(pin, step.device, loaded)) {
      return error(
        res,
        409,
        `The chat model is loaded on ${loaded}; this request is pinned to ${step.device}. Change the text backend in Settings or drop the pin.`,
        { type: 'engine_pin_not_met' }
      )
    }
  }

  const records: RanOnRecord[] = []
  const count = type === 'chat' ? deps.chatSteps : undefined
  const before = await count?.()
  const out = reportingResponse(
    res,
    pin,
    step,
    () => {
      const ran = ranOnFor(step, records)
      const before = [...(missed ? [missed] : []), ...(moved ? [moved] : [])]
      if (!before.length && !waiting) return ran
      return {
        ...ran,
        ...(planned ? { planned } : {}),
        fallback_from: [...before, ...ran.fallback_from, ...(waiting ? [waiting] : [])]
      }
    },
    count && (async () => stepsBetween(before, await count()))
  )
  const preference = preferenceFor(step.device)
  if (type === 'video') {
    const payload = { ...request.input, ...(model ? { model } : {}) }
    const job = (): Promise<void> => runVideoJob(deps, payload, out)
    await deps.captureRanOn(records, () =>
      preference ? deps.withPreference(modality, preference, job) : job()
    )
    return
  }

  let inner: http.IncomingMessage
  if (type === 'stt') {
    const built = multipartBody({ ...request.input, ...(model ? { model } : {}) })
    if (typeof built === 'string') return error(res, 400, built)
    inner = innerRequest(ROUTES[type], req, built.body, built.contentType)
  } else {
    const payload = {
      ...request.input,
      ...(model ? { model } : {}),
      ...(typeof body.stream === 'boolean' ? { stream: body.stream } : {})
    }
    inner = innerRequest(
      ROUTES[type],
      req,
      Buffer.from(JSON.stringify(payload)),
      'application/json'
    )
  }

  const run = (): Promise<void> | void => deps.handlers[type](inner, out, rid)
  // The ladder starts on the planned device; a pin also refuses any other device (reportingResponse).
  await deps.captureRanOn(records, () =>
    preference ? deps.withPreference(modality, preference, run) : run()
  )
  // Its pair is timed after a reply, not as the request arrives: llama.cpp then has the model loaded.
  if (!named.engine && res.statusCode < 400) copies?.replied?.()
}
