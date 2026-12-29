import type http from 'node:http'
import { AIRequestHandle } from '../ai-request-log'
import type { AIModality } from '../../shared/ai-request-log'
import { FALLBACK_HEADER } from './early-stream'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import {
  ENGINE_TYPES,
  checkVideoSafety,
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
  type ProviderPrefs,
  type RouteStep,
  DESKTOP_ENGINE_TYPES as DESKTOP_TYPES,
  backendPreferenceFor as preferenceFor,
  desktopEngines,
  lemonadeEngines,
  DEFAULT_IMAGE_STRENGTH,
  lemonadeImageRequest,
  lemonadeVideoRequest,
  resolveVideoRequest,
  videoArchitecture,
  type VideoGenerationRequestContract,
  apiFirst,
  lemonadeRecipeLeads,
  mergeHosts,
  ownEnginesFirst,
  type HostEngines,
  isDesktopEngineType as isDesktopType,
  reportedDevice,
  engineRanOn,
  hostedEngine,
  type EngineRanOn,
  unsizedModel,
  type DesktopEngineType as DesktopType
} from '@offgrid/models'

import {
  lemonadeInfo,
  ranHeaders,
  runOnLemonade,
  sendLemonadeVideo,
  type LemonadeBody,
  type LemonadeHost,
  wholeTranscriptFormat,
  type NotDone
} from './lemonade-host'
import { pinAllows, pinMissed, pinOf, type EnginePin } from './engine-pin'
import type { EngineApiDown } from './lemonade-process'
import type { MlxChoice } from './mlx-choice'
import type { EnginesReport } from '../../shared/engines-report'

/** The model in every format this machine's engines read for the type: search is ONNX here, GGUF on Lemonade. */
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
  /** Lemonade, when it runs beside the app: a second host the router can plan onto. */
  lemonade?: LemonadeHost
  /** The app's own API while it is not running. */
  lemonadeDown?: EngineApiDown
  /** The chat model's richer version of a picture prompt, when the person has that on. */
  enhanceImagePrompt?: (prompt: string, start?: Buffer) => Promise<string>
  /** The same steps the app's own chat takes first: web pictures, message order, the thinking switch. */
  prepareChat: (chat: Record<string, unknown>, model: string) => Promise<void>
  /** The text as our core's voice reads it; throws for a voice it cannot speak. */
  speechInput: (text: string, voice: string) => Promise<Record<string, unknown>>
  /** A picture named by a data URL or an address. */
  fetchImage: (reference: string) => Promise<{ data: Buffer }>
  /** The person's size, steps and guidance for a picture model. */
  imageDefaults?: (model: string) => Parameters<typeof lemonadeImageRequest>[2]
  /** Steps each chip has done for the chat model since it started, as the engine counts them. */
  chatSteps?: () => Promise<ChatSteps | undefined>
  /** A video model's own settings on this computer. */
  videoDefaults?: (weight: string) => Partial<VideoGenerationRequestContract>
  /** Why a chat model cannot run on the Intel NPU yet (its first compile is running, or failed), starting that
   *  compile; undefined when the NPU has it compiled. */
  npuWait?: (model: string) => Promise<string | undefined>
  /** A chat model installed both as a GGUF and as an MLX folder, and which of the two runs it here. */
  mlxChoice?: (model: string) => MlxChoice | undefined
  /** A chat on this model was answered: its pair may now be measured, with llama.cpp warm. */
  mlxReplied?: (model: string) => void
}

/** This request's engines with the Intel NPU set aside for chat, and why: the GPU answers meanwhile. */
function npuSetAside(engines: HostEngines, reason: string): HostEngines {
  return {
    ...engines,
    capabilities: engines.capabilities.map((capability) =>
      capability.runtime === 'llama.cpp'
        ? { ...capability, devices: capability.devices.filter((device) => device !== 'intel-npu') }
        : capability
    ),
    unavailable: [
      ...engines.unavailable.filter(
        (pair) => !(pair.runtime === 'llama.cpp' && pair.device === 'intel-npu')
      ),
      {
        runtime: 'llama.cpp',
        device: 'intel-npu',
        types: ['chat'],
        reason: { code: 'compiling', detail: reason }
      }
    ]
  }
}

/** Every engine this machine offers: the desktop scan, plus Lemonade's own probe when it runs. */
async function machineEngines(
  deps: Pick<EngineRunDeps, 'facts' | 'lemonade'>,
  recipe?: string
): Promise<{
  all: HostEngines
  own: HostEngines
  api?: HostEngines
}> {
  const own = desktopEngines(await deps.facts())
  const info = deps.lemonade ? await lemonadeInfo(deps.lemonade) : undefined
  if (!info) return { all: own, own }
  const second = lemonadeEngines(info, recipe)
  return {
    all: mergeHosts(own, second),
    own,
    ...(deps.lemonade?.ours ? { api: second } : {})
  }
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
  deps: Pick<EngineRunDeps, 'facts' | 'lemonade'>
): Promise<EnginesReport> {
  const { all: engines, own } = await machineEngines(deps)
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
    input:
      body.input && typeof body.input === 'object' ? (body.input as Record<string, unknown>) : {}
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

type Moved = EngineRanOn['fallback_from'][number]

/** The move to name in a reply when the API would have led this request but is not running. */
function movedOffApi(down: EngineApiDown | undefined, request: EngineRequest): Moved | undefined {
  if (!down || request.engine || request.provider?.order) return undefined
  const device = down.device as EngineDevice
  const wanted = request.device ?? request.provider?.prefer_devices?.[0]
  if (wanted && wanted !== device) return undefined
  if (!apiFirst(request.type, device) || !down.models.includes(request.model)) return undefined
  return { runtime: 'lemonade', device, reason: down.reason }
}

const LOG_MODALITY: Record<DesktopType, AIModality> = {
  chat: 'text',
  embed: 'embedding',
  rerank: 'embedding',
  image: 'image',
  stt: 'stt',
  tts: 'tts',
  video: 'video'
}

/** The input as the request log keeps it: a recording as audio, not as one long word. */
function loggedInput(input: Record<string, unknown>): Record<string, unknown> {
  const { audio } = input
  return typeof audio === 'string' && !audio.startsWith('data:')
    ? { ...input, audio: `data:audio/wav;base64,${audio}` }
    : input
}

const refused = (status: number, message: string, type = 'invalid_request_error'): NotDone => ({
  status,
  message,
  type
})

/** The request as Lemonade's engines take it, with the app's own settings, or why it cannot go there. */
async function lemonadeBody(
  type: DesktopType,
  body: Record<string, unknown>,
  request: EngineRequest,
  deps: EngineRunDeps
): Promise<LemonadeBody | NotDone> {
  const { model } = request
  const payload: Record<string, unknown> = { ...request.input, ...(model ? { model } : {}) }
  // Lemonade gets the same two gates as our own video API: Pro, then the safety check.
  if (type === 'video') {
    if (!(await deps.gatewayJson('GET', '/v1/videos/models')))
      return { status: 402, message: PRO_VIDEO, type: 'pro_required' }
    const verdict = checkVideoSafety({
      text: typeof payload.prompt === 'string' ? payload.prompt : '',
      hasPersonPhoto: Boolean(payload.image ?? payload.references),
      consent: body.consent === true
    })
    if (!verdict.ok) return { status: 422, message: verdict.reason, type: 'safety_refused' }
    if (videoArchitecture(model)) {
      // Our own video API's defaults and prompt form, so a clip looks the same on either engine.
      const asked = { ...payload, model } as unknown as VideoGenerationRequestContract
      try {
        const clip = resolveVideoRequest(asked, deps.videoDefaults?.(model))
        const settings = lemonadeVideoRequest(model, clip)
        Object.assign(payload, { ...settings, ...payload, prompt: settings.prompt })
      } catch (cause) {
        return refused(400, (cause as Error).message)
      }
    }
  }
  // ExecuTorch reads plain text itself; our core takes the app's own reading of it.
  const readsText = deps.lemonade?.recipes?.[model] === 'executorch'
  if (type === 'tts' && !readsText && !payload.raw_prompt && typeof payload.input === 'string') {
    const voice = typeof payload.voice === 'string' ? payload.voice : ''
    try {
      if (voice) Object.assign(payload, await deps.speechInput(payload.input, voice))
    } catch (cause) {
      return refused(422, (cause as Error).message, 'voice_not_supported')
    }
  }
  let revised: Record<string, unknown> | undefined
  if (type === 'chat') {
    // A picture that cannot be fetched stays as it was asked, so the model returns its own error.
    await deps.prepareChat(payload, model).catch(() => undefined)
  }
  // Text past the model's limit is cut, as our own search does, not refused.
  if (type === 'embed' || type === 'rerank') payload.truncate ??= true
  // Our own picture engine's settings, so a picture looks the same on either engine.
  if (type === 'image' && model) {
    const [first] = Array.isArray(payload.input_references) ? payload.input_references : []
    const reference = typeof first === 'string' ? first : first?.image_url?.url
    delete payload.input_references
    let start: Buffer | undefined
    if (typeof reference === 'string') {
      try {
        start = (await deps.fetchImage(reference)).data
      } catch (cause) {
        return refused(400, `Could not read the starting picture: ${(cause as Error).message}`)
      }
      payload.init_image = start.toString('base64')
      payload.strength ??= DEFAULT_IMAGE_STRENGTH
    }
    Object.assign(payload, lemonadeImageRequest(model, payload, deps.imageDefaults?.(model)))
    if (typeof payload.prompt === 'string' && deps.enhanceImagePrompt) {
      payload.prompt = await deps.enhanceImagePrompt(payload.prompt, start)
      revised = { revised_prompt: payload.prompt }
    }
  }
  const whole = type === 'stt' ? wholeTranscriptFormat(payload.response_format) : {}
  if (whole.response_format) payload.response_format = whole.response_format
  const form = type === 'stt' ? multipartBody(payload) : undefined
  if (typeof form === 'string') return refused(400, form)
  return form
    ? {
        body: new Uint8Array(form.body),
        contentType: form.contentType,
        ...(whole.sttReply ? { sttReply: whole.sttReply } : {})
      }
    : {
        body: JSON.stringify({
          ...payload,
          ...(type === 'chat' && typeof body.stream === 'boolean' ? { stream: body.stream } : {})
        }),
        contentType: 'application/json',
        notes: revised
      }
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
  if (!isDesktopType(type)) {
    return error(res, 400, `Field "type" must be one of: ${ENGINE_TYPES.join(', ')}.`)
  }
  const named = engineRequest(type, body, deps.userPreference(DESKTOP_TYPES[type].modality))
  // A model in both forms runs on MLX where MLX was measured faster with the same answers, and when the
  // request names the MLX folder; llama.cpp runs its GGUF when MLX cannot, and always once MLX has failed on it.
  const twin = type === 'chat' ? deps.mlxChoice?.(named.model) : undefined
  const toMlx =
    twin &&
    deps.lemonade?.recipes?.[twin.mlx] === 'mlx' &&
    !twin.failed &&
    !named.engine &&
    (named.model === twin.mlx || twin.use === 'mlx')
  const parsed = toMlx
    ? { ...named, model: twin.mlx }
    : twin?.failed && named.model === twin.mlx && !named.engine
      ? { ...named, model: twin.gguf }
      : named
  const recipe = deps.lemonade?.recipes?.[parsed.model]
  const found = await machineEngines(deps, recipe)
  // The NPU compiles a chat model for minutes on its first use; meanwhile the GPU answers and says why.
  const npuWaits =
    (parsed.device as string | undefined) === 'npu' && type === 'chat' && deps.npuWait
      ? await deps.npuWait(parsed.model)
      : undefined
  const engines = npuWaits ? npuSetAside(found.all, npuWaits) : found.all
  const own = npuWaits ? npuSetAside(found.own, npuWaits) : found.own
  const { api } = found
  // "npu" or "gpu" asks for this machine's chip of that kind, and says why when the work runs elsewhere.
  const { request: asked, family } = readChipFamily(parsed, engines)
  // A model the API does not carry goes straight to the app's engine, with no failed try first. An MLX
  // model goes to the API, which runs MLX, with the app's llama.cpp behind it only when its GGUF is installed.
  const ownOrder = [...new Set(own.capabilities.map((c) => c.runtime))]
  const request =
    recipe === 'mlx' && !asked.engine && !asked.provider?.order?.length
      ? {
          ...asked,
          provider: { ...asked.provider, order: ['lemonade', ...(twin ? ownOrder : [])] }
        }
      : ownEnginesFirst(asked, own, lemonadeRecipeLeads(recipe) ? api : undefined)
  const model = request.model
  const plan = planRoute(request, { ...engines, model: desktopModel(type, model, engines) })
  const step = plan.steps[0]
  if (!step) {
    return error(res, 422, `Nothing on this machine can run this ${type} request.`, {
      rejected: plan.rejected,
      unavailable: engines.unavailable
    })
  }
  const pin = pinOf(plan, request)
  const pinned = pin !== 'none'
  const { modality } = DESKTOP_TYPES[type]
  let next: RouteStep | undefined
  let moved: Moved | undefined =
    pinned || deps.lemonade ? undefined : movedOffApi(deps.lemonadeDown, asked)
  const planned = moved
    ? { runtime: moved.runtime, device: moved.device }
    : { runtime: step.runtime, device: step.device }
  const missed = family && missedChip(family, type, step, engines)
  // A request that named no device still hears of a faster engine the person can unlock (the NVIDIA speed-up
  // download, a newer driver), after any real move, so the headers still name the move first.
  const waiting = family || pinned ? undefined : missedEngine(type, step, engines)
  if (step.runtime === 'lemonade' && deps.lemonade) {
    next = pinned ? undefined : plan.steps.find(({ runtime }) => runtime !== 'lemonade')
    const host = deps.lemonade
    const log = new AIRequestHandle({
      modality: LOG_MODALITY[type],
      source: 'API',
      model,
      request: loggedInput(request.input)
    })
    const canMove = Boolean(next)
    // The prompt rewriter's own request belongs to the picture it is for.
    const failed = await log.run(async () => {
      const upstream = await lemonadeBody(type, body, request, deps)
      return 'message' in upstream
        ? upstream
        : runOnLemonade(host, step, type, model, upstream, res, { pin, canMove, log })
    })
    if (!failed) return
    log.finish(undefined, new Error(failed.message))
    if (!next || failed.type === 'safety_refused' || failed.type === 'pro_required') {
      return error(res, failed.status, failed.message, { type: failed.type })
    }
    // The engine that failed by name: MLX, for an MLX model Lemonade could not run.
    moved = { runtime: hostedEngine(step), device: step.device, reason: failed.message }
  }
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

  // The app's own engine does the work: planned, or taking over from the API.
  const runs = next && moved ? next : step
  const records: RanOnRecord[] = []
  const count = type === 'chat' ? deps.chatSteps : undefined
  const before = await count?.()
  const out = reportingResponse(
    res,
    pin,
    step,
    () => {
      const ran = ranOnFor(runs, records)
      const before = [...(missed ? [missed] : []), ...(moved ? [moved] : [])]
      if (!before.length && !waiting) return ran
      return {
        ...ran,
        ...(moved ? { planned } : {}),
        fallback_from: [...before, ...ran.fallback_from, ...(waiting ? [waiting] : [])]
      }
    },
    count && (async () => stepsBetween(before, await count()))
  )
  const preference = preferenceFor(runs.device)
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
    // MLX could not run it: llama.cpp runs the same model's GGUF.
    const own = moved && twin && model === twin.mlx ? twin.gguf : model
    const payload = {
      ...request.input,
      ...(own ? { model: own } : {}),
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
  // Its pair is measured after a reply, not as the request arrives: llama.cpp then has the model loaded.
  if (twin && !twin.measured && !twin.failed && res.statusCode < 400) deps.mlxReplied?.(twin.gguf)
}

/** GET /v1/run/videos/{id}/content: a clip a locked Lemonade made for /v1/run. */
export async function handleRunVideo(
  id: string,
  res: http.ServerResponse,
  deps: Pick<EngineRunDeps, 'lemonade'>
): Promise<void> {
  if (!deps.lemonade) return error(res, 404, `No finished video ${id}.`)
  await sendLemonadeVideo(deps.lemonade, id, res)
}
