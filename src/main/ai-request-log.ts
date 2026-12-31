import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import type { AIRequestRecord, AIModality } from '../shared/ai-request-log'
import { AI_LOG_POLICY } from '../shared/ai-request-log'
import type { RuntimeBackend } from '../shared/runtime-backends'

type Metadata = {
  modality: AIModality
  source: string
  model?: string
  backend?: string
  request?: unknown
  signal?: AbortSignal
  isCancelled?: (error: unknown) => boolean
  /** False keeps this request out of usage statistics; the request log still keeps it.
   *  For work that is part of another feature (a Studio key still is not an image generation). */
  countAsGeneration?: boolean
}
type Update = Partial<
  Pick<AIRequestRecord, 'model' | 'effectiveRequest' | 'metrics' | 'response' | 'source'>
> & { backend?: string | null }
type Sink = (record: AIRequestRecord) => void
/** Where one request ran: its backend, model and engine, and why an earlier engine did not take it. */
type RanOn = {
  backend?: string
  model?: string
  engine?: string
  takeover?: string
  build?: string
}
let sink: Sink | undefined
let epoch = 0
const context = new AsyncLocalStorage<AIRequestHandle>()
const unrecorded = new AsyncLocalStorage<true>()
/** Counts a caller attaches to the requests it starts, such as a prompt breakdown. */
const extraMetrics = new AsyncLocalStorage<Record<string, unknown>>()
/** Where a /v1/run request ran: the request log appends each finished top-level record here. */
const ranOnSink = new AsyncLocalStorage<RanOn[]>()

/** Run `fn` so every top-level request it starts reports its backend, model and engine to `records` when it ends. */
export function withRanOnCapture<T>(records: RanOn[], fn: () => T): T {
  return ranOnSink.run(records, fn)
}
/** Who asked for this work: the browser extension, or (by default) the app or the gateway API. */
const requestOrigin = new AsyncLocalStorage<'extension'>()

/** What a text request is for, for usage statistics: a reply someone waits on in chat, a step of a
 *  computer or web task, or (by default) something the app writes for itself. */
export type AIRequestPurpose = 'chat' | 'task' | 'background'
const requestPurpose = new AsyncLocalStorage<AIRequestPurpose>()

/** Run `fn` as work with this purpose. Call it inside a queue job: a queued job runs in the queue's scope. */
export function withAIRequestPurpose<T>(purpose: AIRequestPurpose, fn: () => T): T {
  return requestPurpose.run(purpose, fn)
}

/** Where a request came from, for usage statistics. */
export type AIRequestOrigin = 'app' | 'api' | 'extension'

/**
 * What one top-level request was, without its content: the input to opt-in usage statistics.
 * Nested attempts (a retry inside a request) are not reported on their own.
 */
export interface AIRequestOutcome {
  modality: AIModality
  origin: AIRequestOrigin
  purpose: AIRequestPurpose
  model?: string
  backend?: string
  status: 'completed' | 'failed' | 'cancelled'
  durationMs: number
  /** True when the request carried an image for the model to read. */
  hasImage: boolean
  /** Video only: true when the clip started from an image (a start image or a continued shot). */
  hasInitImage?: boolean
  error?: unknown
  metrics?: Record<string, unknown>
}

/** Observes request starts and ends. Never sees prompts or replies. */
export interface AIRequestObserver {
  started(request: {
    id: string
    modality: AIModality
    origin: AIRequestOrigin
    model?: string
  }): void
  finished(request: { id: string } & AIRequestOutcome): void
}
let observer: AIRequestObserver | undefined

/** Install the usage-statistics observer. It runs inline, so it must not block or throw. */
export function setAIRequestObserver(next: AIRequestObserver | undefined): void {
  observer = next
}

/**
 * Run `fn` so the request log records `metrics` beside the engine's own on each request `fn`
 * starts (not on their nested attempts). Only the request log sees them; usage statistics do not.
 */
export function withAIRequestMetrics<T>(metrics: Record<string, unknown>, fn: () => T): T {
  return extraMetrics.run(metrics, fn)
}

/** Run `fn` as work the browser extension asked for. */
export function withExtensionRequestOrigin<T>(fn: () => T): T {
  return requestOrigin.run('extension', fn)
}

function currentOrigin(): AIRequestOrigin {
  if (requestOrigin.getStore() === 'extension') return 'extension'
  return gatewayCaller.getStore() ? 'api' : 'app'
}

function carriesImage(request: unknown): boolean {
  const messages = (request as { messages?: unknown } | undefined)?.messages
  if (!Array.isArray(messages)) return false
  return messages.some(
    (message) =>
      Array.isArray((message as { content?: unknown } | null)?.content) &&
      (message as { content: unknown[] }).content.some(
        (part) => (part as { type?: unknown } | null)?.type === 'image_url'
      )
  )
}
function carriesInitImage(request: unknown): boolean {
  const initImage = (request as { initImage?: unknown } | undefined)?.initImage
  return typeof initImage === 'string' && initImage.length > 0
}

/** The gateway request a record belongs to: which API key sent it, once the key is checked. */
const gatewayCaller = new AsyncLocalStorage<{ keyName?: string }>()

/** Run one gateway request; records it starts can then be told which API key sent it. */
export function withGatewayRequestScope<T>(fn: () => T): T {
  return gatewayCaller.run({}, fn)
}

/** The API key that sent the current gateway request, by its name (never the key itself). */
export function setGatewayRequestKeyName(name: string): void {
  const caller = gatewayCaller.getStore()
  if (caller) caller.keyName = name
}

/** The current gateway request's API key name, if one sent it. */
export function gatewayRequestKeyName(): string | undefined {
  return gatewayCaller.getStore()?.keyName
}

/** Run `fn` as if a request with this key name (or none) sent it: work shared by several
 *  requests (a coalesced batch) names a key only when every one of them came with it. */
export function withGatewayRequestKeyName<T>(name: string | undefined, fn: () => T): T {
  return gatewayCaller.run(name === undefined ? {} : { keyName: name }, fn)
}

/** No database, Electron, network, or synchronous disk access in inference paths. */
export function setAIRequestSink(next: Sink | undefined): void {
  sink = next
  epoch++
}
export function invalidateAIRequests(): void {
  epoch++
}
/**
 * Run work the request log must never keep: not its input, not its output, not that it happened.
 * Every request started inside, however deeply nested, is left out. For audio the user never
 * meant to send anywhere, such as the always-on wake word check.
 */
export function withoutAIRequestLog<T>(fn: () => T): T {
  return unrecorded.run(true, fn)
}
export function currentAIRequest(): AIRequestHandle | undefined {
  return context.getStore()
}

/** Snapshot before callers can mutate their buffers. Limits are explicit in the viewer. */
export function snapshotAIValue(value: unknown): unknown {
  let budget = AI_LOG_POLICY.maxPayloadChars as number
  let mediaBudget = AI_LOG_POLICY.maxAttachmentBytes * 2
  const seen = new WeakSet<object>()
  function visit(v: unknown, depth: number): unknown {
    if (budget <= 0 || depth > 15) return '[Not retained: log size limit]'
    if (typeof v === 'string') {
      if (/^data:(image\/(png|jpeg|webp)|audio\/[\w.+-]+);base64,/i.test(v)) {
        if (v.length > mediaBudget) return '[Media not retained: log size limit]'
        mediaBudget -= v.length
        return v
      }
      const result = v.slice(0, budget)
      budget -= result.length
      return result.length < v.length ? `${result}\n[Truncated: log size limit]` : result
    }
    if (v === null || typeof v === 'number' || typeof v === 'boolean') {
      budget -= 16
      return v
    }
    if (typeof v !== 'object') return undefined
    if (seen.has(v)) return '[Repeated reference]'
    seen.add(v)
    if (v instanceof Error) return { message: visit(v.message, depth + 1), name: v.name }
    if (Array.isArray(v)) return v.slice(0, 8192).map((item) => visit(item, depth + 1))
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(v).slice(0, 256)) {
      if (
        /^(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|password|cookie|signal)$/i.test(
          key
        )
      )
        continue
      result[key] = visit(item, depth + 1)
    }
    return result
  }
  try {
    return visit(value, 0)
  } catch {
    return '[Payload unavailable]'
  }
}

export class AIRequestHandle {
  readonly id = randomUUID()
  private readonly generation = epoch
  private readonly enabled = !!sink && unrecorded.getStore() !== true
  private done = false
  private content = ''
  private reasoning = ''
  private runtime?: RuntimeBackend
  private readonly parent = context.getStore()
  private readonly extraMetrics?: Record<string, unknown>
  /** The metrics scope this handle runs in, so nested handles at any depth skip it once captured. */
  private readonly metricsScope?: Record<string, unknown>
  private readonly observed: boolean
  private readonly origin: AIRequestOrigin = currentOrigin()
  private readonly purpose: AIRequestPurpose = requestPurpose.getStore() ?? 'background'
  private readonly hasImage: boolean
  private readonly hasInitImage: boolean
  private record: AIRequestRecord
  constructor(meta: Metadata) {
    const parent = context.getStore()
    const extra = extraMetrics.getStore()
    this.metricsScope = extra
    if (extra && parent?.metricsScope !== extra) this.extraMetrics = extra
    this.observed =
      !!observer && !parent && unrecorded.getStore() !== true && meta.countAsGeneration !== false
    this.hasImage = this.observed && meta.modality === 'text' && carriesImage(meta.request)
    this.hasInitImage = this.observed && meta.modality === 'video' && carriesInitImage(meta.request)
    this.record = {
      id: this.id,
      parentId: parent?.id,
      modality: meta.modality,
      source: meta.source,
      model: meta.model,
      backend: meta.backend,
      status: 'running',
      startedAt: Date.now(),
      preview: '',
      request: this.enabled ? snapshotAIValue(meta.request) : undefined
    }
    const keyName = gatewayCaller.getStore()?.keyName
    if (keyName !== undefined) this.record.keyName = keyName
    this.publish()
    if (this.observed) {
      try {
        observer?.started({
          id: this.id,
          modality: meta.modality,
          origin: this.origin,
          ...(meta.model ? { model: meta.model } : {})
        })
      } catch {
        /* Statistics must never break generation. */
      }
    }
  }
  private publish(): void {
    if (!this.enabled || this.generation !== epoch) return
    try {
      sink?.({ ...this.record })
    } catch {
      /* Recording must never break generation. */
    }
  }
  update(update: Update): void {
    this.keepRanOn(update)
    if (!this.enabled) return
    try {
      Object.assign(this.record, snapshotAIValue(update))
    } catch {
      /* best effort */
    }
  }
  /** Keep request evidence separate from the live state, which is cleared on unload. */
  useRuntime(runtime: RuntimeBackend): void {
    // Kept even when the engine does not name its chip, which is all the check below looks at.
    if (runtime.takeover && !this.done) this.keepTakeover(runtime.takeover)
    if (runtime.state === 'loaded' && runtime.backend) this.keepRanOn({ backend: runtime.backend })
    if (runtime.state === 'loaded' && runtime.build) this.ranOn.build = runtime.build
    if (
      (!this.enabled && !this.observed) ||
      this.done ||
      runtime.state !== 'loaded' ||
      !runtime.backend
    )
      return
    if (
      this.runtime?.id === runtime.id &&
      this.runtime.model === runtime.model &&
      this.runtime.backend === runtime.backend &&
      this.runtime.device === runtime.device &&
      this.runtime.detail === runtime.detail
    )
      return
    this.runtime = { ...runtime }
    this.record.backend = runtime.backend
    this.publish()
  }
  delta(text: string, kind: 'content' | 'reasoning'): void {
    if (!this.enabled) return
    if (kind === 'content')
      this.content = (this.content + text).slice(0, AI_LOG_POLICY.maxPayloadChars)
    else this.reasoning = (this.reasoning + text).slice(0, AI_LOG_POLICY.maxPayloadChars)
  }
  /** Read only the submitted media, before its owner removes a temporary file. */
  async inputFile(file: string, mime = 'audio/wav'): Promise<void> {
    if (!this.enabled) return
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(file, 'r')
      const size = (await handle.stat()).size
      if (size > AI_LOG_POLICY.maxAttachmentBytes) {
        this.update({ effectiveRequest: { file, media: '[Not retained: larger than 8 MB]' } })
        return
      }
      const bytes = Buffer.alloc(size)
      const read = await handle.read(bytes, 0, size, 0)
      this.update({
        effectiveRequest: {
          file,
          media: `data:${mime};base64,${bytes.subarray(0, read.bytesRead).toString('base64')}`
        }
      })
    } catch {
      /* Missing input still reaches the runtime's normal error path. */
    } finally {
      await handle?.close().catch(() => {})
    }
  }
  finish(result: unknown, error?: unknown, cancelled = false): void {
    if (this.done) return
    this.done = true
    this.record.finishedAt = Date.now()
    this.record.durationMs = this.record.finishedAt - this.record.startedAt
    this.record.status = cancelled ? 'cancelled' : error !== undefined ? 'failed' : 'completed'
    try {
      if (this.enabled) {
        if (error !== undefined)
          this.record.error = String(error instanceof Error ? error.message : error).slice(0, 4096)
        if (result && typeof result === 'object') {
          const output = result as Record<string, unknown>
          if (!this.runtime && typeof output.computeBackend === 'string')
            this.record.backend = output.computeBackend
          if (typeof output.model === 'string') this.record.model = output.model
          if (output.metrics && typeof output.metrics === 'object')
            this.record.metrics = snapshotAIValue({
              ...output.metrics,
              ...(this.record.backend ? { computeBackend: this.record.backend } : {})
            }) as Record<string, unknown>
        }
        if (this.extraMetrics)
          this.record.metrics = {
            ...this.record.metrics,
            ...(snapshotAIValue(this.extraMetrics) as Record<string, unknown>)
          }
        this.record.response = snapshotAIValue(
          this.record.response ?? result ?? { content: this.content, reasoning: this.reasoning }
        )
        if (this.reasoning)
          this.record.response = { result: this.record.response, reasoning: this.reasoning }
        if (this.runtime) {
          this.record.backend = this.runtime.backend
          this.record.metrics = {
            ...this.record.metrics,
            computeBackend: this.runtime.backend,
            runtime: { ...this.runtime }
          }
          // A successful retry owns the parent result. Failed attempts retain
          // their own evidence without labelling the eventual fallback result.
          if (
            this.record.status === 'completed' &&
            this.record.modality !== 'text' &&
            this.parent?.record.modality === this.record.modality
          )
            this.parent.useRuntime(this.runtime)
        }
      }
    } catch {
      /* A malformed payload must not change the inference result. */
    }
    this.publish()
    this.observe(result, error)
  }
  private observe(result: unknown, error: unknown): void {
    if (this.record.status === 'running' || this.record.status === 'interrupted') return
    if (!this.parent) this.reportRanOn(result)
    if (!this.observed) return
    try {
      const output = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
      const metrics =
        output.metrics && typeof output.metrics === 'object'
          ? (output.metrics as Record<string, unknown>)
          : undefined
      const backend =
        this.runtime?.backend ??
        (typeof output.computeBackend === 'string' ? output.computeBackend : undefined) ??
        (typeof metrics?.computeBackend === 'string' ? metrics.computeBackend : undefined) ??
        this.record.backend
      const model = typeof output.model === 'string' ? output.model : this.record.model
      const asksForTool = Array.isArray(output.toolCalls) && output.toolCalls.length > 0
      observer?.finished({
        id: this.id,
        modality: this.record.modality,
        origin: this.origin,
        // A round that only asks for a tool is a step towards the reply, not the reply.
        purpose: this.purpose === 'chat' && asksForTool ? 'background' : this.purpose,
        ...(model ? { model } : {}),
        ...(backend ? { backend } : {}),
        status: this.record.status,
        durationMs: this.record.durationMs ?? 0,
        hasImage: this.hasImage,
        ...(this.record.modality === 'video' ? { hasInitImage: this.hasInitImage } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(metrics ? { metrics } : {})
      })
    } catch {
      /* Statistics must never change the inference result. */
    }
  }
  /** Where it ran, kept even with the request log off: a /v1/run caller is told either way. */
  private ranOn: RanOn = {}
  private keepTakeover(reason: string): void {
    this.ranOn.takeover = reason
    // A picture's prompt is rewritten by the chat model: its takeover is not the picture engine's.
    if (this.parent?.record.modality === this.record.modality) this.parent.keepTakeover(reason)
  }
  private keepRanOn(update: Update): void {
    if (!ranOnSink.getStore()) return
    const engine = update.metrics?.engine
    if (typeof update.backend === 'string') this.ranOn.backend = update.backend
    if (typeof update.model === 'string') this.ranOn.model = update.model
    if (typeof engine === 'string') this.ranOn.engine = engine
    const takeover = update.metrics?.takeover
    if (typeof takeover === 'string') this.ranOn.takeover = takeover
    const build = update.metrics?.build
    if (typeof build === 'string') this.ranOn.build = build
  }
  /** Tell a /v1/run caller where this request ran (withRanOnCapture). */
  private reportRanOn(result: unknown): void {
    const records = ranOnSink.getStore()
    if (!records) return
    const output = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
    const backend =
      this.runtime?.backend ??
      (typeof output.computeBackend === 'string' ? output.computeBackend : undefined) ??
      this.record.backend ??
      this.ranOn.backend
    const model =
      typeof output.model === 'string' ? output.model : (this.record.model ?? this.ranOn.model)
    const engine = this.record.metrics?.engine ?? this.ranOn.engine
    const takeover = this.runtime?.takeover ?? this.ranOn.takeover
    records.push({
      ...(backend ? { backend } : {}),
      ...(model ? { model } : {}),
      ...(typeof engine === 'string' ? { engine } : {}),
      ...(takeover ? { takeover } : {}),
      ...(this.ranOn.build ? { build: this.ranOn.build } : {})
    })
  }
  run<T>(fn: () => T): T {
    return context.run(this, fn)
  }
}

/** An engine's failure in one short line, for the reply that names the takeover. */
export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim().slice(0, 300)
}

export async function recordAIRequest<T>(
  meta: Metadata,
  fn: (log: AIRequestHandle) => Promise<T>
): Promise<T> {
  const log = new AIRequestHandle(meta)
  return log.run(async () => {
    try {
      const result = await fn(log)
      log.finish(result, undefined, meta.signal?.aborted)
      return result
    } catch (error) {
      let cancelled =
        meta.signal?.aborted || (error instanceof Error && error.name === 'AbortError')
      try {
        cancelled ||= meta.isCancelled?.(error) === true
      } catch {
        /* Best-effort status classification. */
      }
      log.finish(undefined, error, cancelled)
      throw error
    }
  })
}
