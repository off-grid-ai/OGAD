// Chat's llama.cpp model, loaded and run through OGAI-E's SDK. Which model, what the person chose for it, and what to do
// when it stops stay with LLMService.
import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  ConnectionError,
  OgaiError,
  type LoadedModel,
  type LoadSettings,
  type Ogai,
  type ReplyByType,
  type StoppedModel
} from '@ogai/sdk'
import { currentAIRequest } from '../ai-request-log'
import { LOAD_FAILURE_CODES, type LoadFailureCode, type LoadFailureFacts } from 'ogai-e'
import { failureWords } from '../llama-error'
import {
  chipName,
  enginesAnswered,
  leaveNewEngines,
  ogai,
  ogaiAddress,
  ogaiRunning,
  useCurrentEngines
} from '../ogai'
import { engineBuild, ogaiEngineDir } from '../runtime-env'
import type { TeardownOutcome } from './engine-teardown'
import { ModelServerError, serverResponseError } from './http-post'
import { chatRequest, ogaiChat } from './ogai-chat'
import { createCompletionStreamAccumulator, type StreamOptions, type StreamResult } from './stream'
import { detectThinkingDialect, type ThinkingDialect } from 'ogai-e'
import type { RuntimeBackend } from '../../shared/runtime-backends'

/** Why a model did not load or stay loaded. `engine_missing`: it needs an engine this build does not carry. */
export interface EngineFailure {
  code: LoadFailureCode | 'engine_missing' | 'unknown'
  /** What to tell the person. */
  reason: string
}

/** What a loaded engine says about itself and its model. */
export interface LoadedFacts {
  build: ReturnType<typeof engineBuild>
  placement: Pick<RuntimeBackend, 'backend' | 'device'> | undefined
  gpuOffload: { layers: number; total: number } | null
  layers: { gpu: number; total: number } | undefined
  /** Which thinking controls the model understands, from the chat template it publishes. */
  thinkingDialect: ThinkingDialect
  /** Team mode through OGAI-E: the chats it runs at once, the most the memory holds, and the tokens they share. */
  chats?: { atOnce: number; most: number; sharedTokens: number }
}

/** The process ended without being told to by this class. */
export interface EngineStop {
  code: number | null
  signal: NodeJS.Signals | null
  /** It never got its model loaded: a failed launch, not a crash. */
  loading: boolean
  failure: EngineFailure | null
}

export interface EngineEvents {
  stopped: (stop: EngineStop) => void
  /** The GPU stopped responding while the model was loaded. */
  deviceFault: () => void
  /** Whether it is up changed, or may have. */
  changed: () => void
}

/** The chat model's own files. */
export interface ChatModelFiles {
  path: string
  /** The file it reads pictures with. */
  projector?: string
}

/** An engine gets 5 seconds to stop by itself, then is ended by force, and its GPU gets 2 to let go. One still there
 *  after this can't be ended, and whoever needs its memory is told. */
const FREE_WITHIN_MS = 9_000

/** Where a loaded model answers over HTTP. */
export interface LoadedAt {
  port: number
  /** The path its API sits under, before /chat/completions. */
  base: string
  key?: string
  /** What its server calls the model, when it holds more than one. */
  model?: string
  /** What the app calls it, when that is something else: the id our API lists. */
  id?: string
}

/** What came of a load: where it landed, and what it had to give up on the way. */
interface Loaded {
  facts: LoadedFacts
  device: string
  /** Why each better chip was passed over. */
  skipped: string[]
  speculativeOff: boolean
}

/** One name for each set of files: OGAI-E keeps a listed model's files as they were, so a moved model, or one that got
 *  its vision file, is another model to it. */
function listedName({ path: file, projector = '' }: ChatModelFiles, role: string): string {
  const files = createHash('sha256')
    .update(`${file}\n${projector}${role && `\n${role}`}`)
    .digest('hex')
    .slice(0, 8)
  return `${path.basename(file, path.extname(file))}-${files}`
}

/** Tells OGAI-E about a model's files, and gives the name it goes by there. `names` are others it is known by. */
export async function listOnOgai(
  ai: Ogai,
  files: ChatModelFiles,
  role = '',
  names?: string[]
): Promise<string> {
  const model = listedName(files, role)
  await ai.pull(model, {
    recipe: 'llamacpp',
    ...(names ? { names } : {}),
    ...(files.projector
      ? { labels: ['vision'], checkpoints: { main: files.path, mmproj: files.projector } }
      : { checkpoint: files.path })
  })
  return model
}

/** OGAI-E's refusal in the terms chat already acts on: too long, refused, GPU fault, or not answering. */
function chatError(error: unknown): unknown {
  if (!(error instanceof OgaiError)) return error
  if (error instanceof ConnectionError)
    return new ModelServerError('unavailable', error.message, undefined, error)
  return serverResponseError(error.status, JSON.stringify(error.body ?? { message: error.message }))
}

interface Cause {
  code?: unknown
  facts?: LoadFailureFacts
}

/** OGAI-E's cause in the app's words, else OGAI-E's own. */
function failureOf({ code, facts }: Cause, reason: string): EngineFailure {
  return typeof code === 'string'
    ? { code: code as EngineFailure['code'], reason: failureWords(code, facts) ?? reason }
    : { code: 'unknown', reason }
}

/** The cause a failed load carries: in OGAI-E's reply, or on the error itself when OGAI-E did not start. */
function causeOf(error: unknown): Cause {
  if (error instanceof OgaiError) {
    const { cause, facts } = (error.body?.error ?? {}) as {
      cause?: unknown
      facts?: LoadFailureFacts
    }
    return { code: cause, facts }
  }
  const { code, facts } = (error ?? {}) as Cause
  return LOAD_FAILURE_CODES.some((known) => known === code) ? { code, facts } : {}
}

/** Failures that can be the engine's own, and not the model's, the memory's or another program's. */
const ENGINE_FAULTS: ReadonlySet<EngineFailure['code']> = new Set([
  'unknown',
  'missing_library',
  'gpu_fault',
  'engine_start_failed',
  'model_load_unexplained'
])

export class OgaiServer {
  private model: string | null = null
  /** The model has finished loading, so requests may name it. Named earlier, OGAI-E would load it its own way. */
  private ready = false
  private failure: EngineFailure | null = null
  /** A model on its way out. The next one waits for it. */
  private freeing: Promise<void> = Promise.resolve()
  private watching: AbortController | null = null
  /** The load under way. Aborted when its model is stopped before it is in memory. */
  private loading: AbortController | null = null
  /** Ends everything its model is being asked. OGAI-E frees a model only when nothing is running on it. */
  private asking = new AbortController()
  /** How many loads there have been: the engine's own counts start again with each. */
  private loads = 0

  /** `role` tells two copies of one model apart, so that each comes and goes by itself. */
  constructor(
    private readonly events: EngineEvents,
    private readonly role = ''
  ) {}

  /** Changes whenever another engine process holds the model. */
  get pid(): number | undefined {
    return this.model ? this.loads : undefined
  }

  /** Its model is loading, or loaded. */
  isRunning(): boolean {
    return this.model !== null
  }

  loadFailure(): EngineFailure | null {
    return this.failure
  }

  /** Loads the model on the best chip that can hold it. Null when none could, or when it was stopped meanwhile. */
  async start(files: ChatModelFiles, settings: LoadSettings): Promise<Loaded | null> {
    const model = listedName(files, this.role)
    if (this.model !== null && this.model !== model) this.kill()
    // The same model again, somewhere else: this load says from here on when it stops.
    this.watching?.abort()
    this.watching = null
    this.model = model
    this.ready = false
    this.failure = null
    this.loads++
    this.events.changed()
    const load = this.loads
    const loading = new AbortController()
    this.loading = loading
    try {
      await this.freeing
      await useCurrentEngines()
      const ai = await ogai()
      await listOnOgai(ai, files, this.role)
      if (!this.isCurrent(load)) return null
      const loaded = await ai.load(
        model,
        { ...settings, keep_loaded: true },
        { signal: loading.signal }
      )
      if (!this.isCurrent(load)) return null
      this.loading = null
      this.ready = true
      this.watch(ai, model)
      return {
        facts: factsOf(loaded),
        device: loaded.device,
        skipped: loaded.fallback_from.map(({ reason }) => reason),
        speculativeOff: loaded.speculative_off !== undefined
      }
    } catch (error) {
      if (!this.isCurrent(load)) return null
      const reason = error instanceof Error ? error.message : String(error)
      this.failure = failureOf(causeOf(error), reason)
      console.error(`[LLMService] ${model} could not load:`, reason)
      if (ENGINE_FAULTS.has(this.failure.code) && (await leaveNewEngines(reason)))
        return this.isCurrent(load) ? this.start(files, settings) : null
      this.model = null
      this.events.changed()
      return null
    }
  }

  private isCurrent(load: number): boolean {
    return this.model !== null && this.loads === load
  }

  /** Says so when the model's engine, or OGAI-E itself, stops without being told to. */
  private watch(ai: Ogai, model: string): void {
    const watching = new AbortController()
    this.watching = watching
    const ended = (stop: Pick<StoppedModel, 'code' | 'facts' | 'reason'>): void => {
      if (this.watching !== watching) return
      this.forget()
      if (stop.code === 'gpu_fault') this.events.deviceFault()
      const failure = failureOf(stop, stop.reason)
      const stopped = (): void =>
        this.events.stopped({ code: null, signal: null, loading: false, failure })
      if (ENGINE_FAULTS.has(failure.code)) void leaveNewEngines(stop.reason).finally(stopped)
      else stopped()
    }
    const listen = async (): Promise<void> => {
      for await (const stop of ai.stopped({ signal: watching.signal }))
        if (stop.model === model) return ended(stop)
    }
    listen().catch((error: unknown) =>
      ended({ reason: error instanceof Error ? error.message : String(error) })
    )
  }

  private forget(): void {
    this.model = null
    this.ready = false
    this.watching?.abort()
    this.watching = null
    this.loading?.abort()
    this.loading = null
  }

  /** Its pick among `labels`, and how likely each one is. */
  async label(
    question: string,
    labels: readonly string[],
    options: { text: string; signal?: AbortSignal }
  ): Promise<ReplyByType['label']> {
    const model = this.required()
    const until = this.until(options.signal)
    try {
      const reply = await (
        await ogai()
      ).label(question, [...labels], { ...options, signal: until, model })
      enginesAnswered()
      return reply
    } catch (error) {
      if (until.aborted) throw new ModelServerError('aborted', 'aborted')
      throw chatError(error)
    }
  }

  /** One whole answer, as the server's own JSON. */
  async post(body: string, timeoutMs?: number, signal?: AbortSignal): Promise<string> {
    const deadline = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
    const stopped = this.until(signal)
    const until = deadline ? AbortSignal.any([stopped, deadline]) : stopped
    const model = this.required()
    try {
      const ai = await ogai()
      const reply = await ai.run(chatRequest({ ...JSON.parse(body), model }), { signal: until })
      enginesAnswered()
      return JSON.stringify(reply)
    } catch (error) {
      if (stopped.aborted) throw new ModelServerError('aborted', 'aborted')
      if (deadline?.aborted)
        throw new ModelServerError('unavailable', 'LLM request timed out - try a shorter prompt')
      throw chatError(error)
    }
  }

  /** A reply as it is written. Stopped by its caller, it keeps what was said so far. */
  async stream(
    body: string,
    onDelta: (text: string, kind: 'content' | 'reasoning') => void,
    { signal, timeoutMs, onToolCallStart, onToolCallReady, rawReply }: StreamOptions
  ): Promise<StreamResult> {
    const log = currentAIRequest()
    const reply = createCompletionStreamAccumulator(
      (text, kind) => {
        log?.delta(text, kind)
        onDelta(text, kind)
      },
      onToolCallStart,
      onToolCallReady,
      undefined,
      // OGAI-E has read the calls. A tag made up in a chat without tools is still hidden.
      rawReply ? undefined : []
    )
    const silent = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const heard = (): void => {
      clearTimeout(timer)
      if (timeoutMs !== undefined) timer = setTimeout(() => silent.abort(), timeoutMs)
    }
    const stopped = this.until(signal)
    const until = AbortSignal.any([stopped, silent.signal])
    heard()
    try {
      if (!stopped.aborted) {
        const run = await ogaiChat()
        for await (const event of run({ ...JSON.parse(body), model: this.required() }, until)) {
          heard()
          reply.push(event)
        }
        enginesAnswered()
      }
    } catch (error) {
      if (!until.aborted) throw chatError(error)
    } finally {
      clearTimeout(timer)
    }
    if (silent.signal.aborted && !stopped.aborted) throw new Error('LLM request timed out')
    return reply.finish()
  }

  /** Until the caller stops it, or the model is freed. */
  private until(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.asking.signal]) : this.asking.signal
  }

  private required(): string {
    if (this.model && this.ready) return this.model
    throw new ModelServerError('unavailable', 'The chat model is not loaded.')
  }

  async address(): Promise<Required<Omit<LoadedAt, 'id'>> | null> {
    const { model } = this
    if (!model || !this.ready) return null
    const { url, key } = await ogaiAddress()
    return { port: Number(new URL(url).port), base: '/v1', key, model }
  }

  /** OGAI-E answers, and holds the model. */
  async healthy(): Promise<boolean> {
    const { model } = this
    if (!model || !ogaiRunning()) return false
    try {
      const ai = await ogai()
      const held = await ai.loaded({ timeoutMs: 3000 })
      return this.model === model && held.some((one) => one.model === model)
    } catch {
      return false
    }
  }

  /** Tells it to free the model, without waiting. False when there was none. */
  kill(): boolean {
    const { model, ready } = this
    if (!model) return false
    this.forget()
    this.freeing = this.free(model, ready).catch((error: unknown) => {
      console.error('[LLMService] the chat model could not be freed:', error)
    })
    return true
  }

  /** Ends what it is writing, frees the model's memory, and waits until it is free. */
  async terminate(): Promise<TeardownOutcome> {
    const { model, ready } = this
    this.asking.abort()
    this.asking = new AbortController()
    if (!model) {
      await this.freeing
      return 'already-dead'
    }
    this.forget()
    const freed = this.free(model, ready)
    this.freeing = freed.catch(() => {})
    try {
      await freed
      return 'graceful'
    } catch (error) {
      console.error('[LLMService] the chat model could not be freed:', error)
      return 'stuck'
    }
  }

  /** A model stopped while it loads is freed once its engine has let go of the load, however long that takes. */
  private async free(model: string, ready: boolean): Promise<void> {
    if (ogaiRunning())
      await (await ogai()).unload(model, ready ? { timeoutMs: FREE_WITHIN_MS } : {})
  }
}

function factsOf(loaded: LoadedModel): LoadedFacts {
  const { device, layers, chat_template, context, parallel, parallel_max } = loaded
  return {
    build: engineBuild(ogaiEngineDir() ?? ''),
    placement: { backend: chipName(device) },
    gpuOffload: layers ? { layers: layers.gpu, total: layers.total } : null,
    layers,
    thinkingDialect: detectThinkingDialect(chat_template),
    ...(parallel && parallel_max && context
      ? { chats: { atOnce: parallel, most: parallel_max, sharedTokens: context } }
      : {})
  }
}
