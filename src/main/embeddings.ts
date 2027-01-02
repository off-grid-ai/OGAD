import { withStorageDownload } from './model-storage-guard'
import { beginRuntimeBackend, providerLabel } from './runtime-backends'
import { DEFAULT_EMBEDDER, DOCUMENT_EMBEDDER, DOCUMENT_RERANKER } from './embedding-models'
import { getResidencyMode } from './runtime-residency'
import { recordAIRequest, type AIRequestHandle } from './ai-request-log'
import { getBackendPreference } from './backend-preferences'
import { embedOnOgai, freeOnOgai, scoreOnOgai, type SearchAnswer } from './search/search-engine'
import { searchModelFile } from './search/search-files'

/** The builds of each model search uses, best first: full precision for vectors, the small one for re-ranking. */
const EMBEDDER_WEIGHTS = ['model.onnx', 'model_quantized.onnx']
const RERANKER_WEIGHTS = ['model_quantized.onnx']

/** The chip the person chose for search, or undefined to leave it to OGAI-E. */
function chosenChip(): string | undefined {
  const chosen = getBackendPreference('embeddings')
  // On a Mac this setting has always meant Core ML for search, which is the Neural Engine to OGAI-E.
  return chosen === 'auto' ? undefined : chosen === 'metal' ? 'ane' : chosen
}

/**
 * Text -> vector, and how well passages answer a question, on OGAI-E.
 *
 * Every embedding goes through embed(): memory records, document passages, /v1/embeddings, MCP and tool routing.
 * Requests run one at a time, so that a search someone waits on goes ahead of the indexing queued before it.
 */
class EmbeddingService {
  /** Settles once every request scheduled so far has finished; shutdown waits on it. */
  private queue: Promise<unknown> = Promise.resolve()
  /** Requests waiting their turn, one at a time. Interactive ones (a search someone is waiting
   *  on) go ahead of background indexing, which can queue hundreds. */
  private readonly pending: { interactive: boolean; start: () => void }[] = []
  private running = false
  /** When the last interactive request was scheduled or finished (ms epoch). */
  private lastInteractiveAt = 0
  private reportedDevice: string | null = null
  /** Why the last answer ran on its chip and not on a better one or the one the person chose. */
  private reportedFallback: string | undefined
  /** Aborted when the app closes: a model being fetched or loaded must not hold the quit. */
  private readonly closing = new AbortController()
  /** What search shows as its engine while OGAI-E holds its models. */
  private ogaiBackend: ReturnType<typeof beginRuntimeBackend> | null = null
  /** The model files OGAI-E was given, to free them when search lets go of its memory. */
  private readonly ogaiFiles = new Set<string>()

  /** Models whose files are being fetched, each once however many requests wait for it. */
  private readonly fetching = new Map<string, Promise<string>>()

  /** The model's file, fetched on first use. Outside the queue: a download takes minutes, and every other search model
   *  works meanwhile. */
  private modelFile(model: string, weights: readonly string[]): Promise<string> {
    const started = this.fetching.get(model)
    if (started) return started
    const first = this.ogaiBackend
      ? null
      : (this.ogaiBackend = beginRuntimeBackend('embeddings', model))
    const file = searchModelFile(model, weights, this.closing.signal)
      .catch((error: unknown) => {
        // Said of search as a whole only while no other model of it has run.
        if (first && this.ogaiBackend === first && !this.ogaiFiles.size) {
          first.fail(error)
          this.ogaiBackend = null
        }
        throw error
      })
      .finally(() => this.fetching.delete(model))
    this.fetching.set(model, file)
    return file
  }

  /** One request on OGAI-E, which loads the model when it is not in memory. */
  private async onOgai<T>(
    model: string,
    file: string,
    log: AIRequestHandle,
    run: () => Promise<SearchAnswer<T>>
  ): Promise<T> {
    const backend = (this.ogaiBackend ??= beginRuntimeBackend('embeddings', model))
    try {
      this.ogaiFiles.add(file)
      const { result, device, moved } = await run()
      backend.ready(providerLabel(device), undefined, moved)
      backend.recordRequest(log)
      this.reportedDevice = device
      this.reportedFallback = moved
      return result
    } catch (error) {
      backend.fail(error)
      this.ogaiBackend = null
      throw error
    }
  }

  /** Whether search has a model in memory, for the check after the computer wakes. */
  get isRunning(): boolean {
    return this.ogaiFiles.size > 0
  }

  private async freeOgai(): Promise<void> {
    const files = [...this.ogaiFiles]
    this.ogaiFiles.clear()
    this.ogaiBackend?.stop()
    this.ogaiBackend = null
    if (files.length) await freeOnOgai(files)
  }

  /** Stops the request in progress and takes no more. OGAI-E frees its own models as the app closes. */
  async shutdown(): Promise<void> {
    this.closing.abort(new Error('Embedding runtime is shutting down.'))
    await Promise.allSettled([this.queue, ...this.fetching.values()])
    this.reportedDevice = null
  }

  /** Loads the models again, with the chip chosen now, after the requests already scheduled finish. */
  async restart(): Promise<void> {
    await this.queue.catch(() => {})
    this.reportedDevice = null
    await this.freeOgai()
  }

  /** Kept for callers that want to pay the model load cost up front. */
  async init(): Promise<void> {
    await this.generateEmbedding('')
  }

  /**
   * Vectors for `texts`: the one embedding path. `model` is a sentence embedder
   * (DEFAULT_EMBEDDER when omitted). `interactive`: someone is waiting
   * on it (a search), so it runs before background indexing that is already queued.
   */
  async embed(
    texts: string[],
    opts: { model?: string; interactive?: boolean; source?: string } = {}
  ): Promise<number[][]> {
    if (!texts.length) return []
    const model = opts.model ?? DEFAULT_EMBEDDER.model
    // Read here, in the request: a /v1/run plan (device "npu") sets the chip for this request only.
    const chip = chosenChip()
    const source =
      opts.source ??
      (texts.length > 1 ? 'Embedding batch' : texts[0] ? 'Embedding' : 'Embedding warm-up')
    // A cold start may download its model while handling its first request.
    return withStorageDownload(() =>
      this.runModel(
        texts.length === 1
          ? { text: texts[0], pooling: 'mean', normalize: true }
          : { passages: texts.length, characters: texts.reduce((sum, t) => sum + t.length, 0) },
        (log, file) =>
          this.onOgai(model, file, log, () =>
            embedOnOgai(file, texts, { chip, signal: this.closing.signal })
          ),
        opts.interactive === true,
        model,
        EMBEDDER_WEIGHTS,
        source,
        (vectors) => ({ dimensions: vectors[0]?.length ?? 0 })
      )
    )
  }

  /** Load a candidate model and check one vector. Each model is loaded by itself, so a
   *  failed check leaves the models in use untouched. Returns the vector's dimensions. */
  async probeModel(model: string): Promise<number> {
    const [vector] = await this.embed(['Off Grid AI embedding check'], {
      model,
      interactive: true,
      source: 'Embedding model check'
    })
    if (
      !vector?.length ||
      vector.length > 4096 ||
      vector.some((value) => !Number.isFinite(value))
    ) {
      throw new Error('This model returned an invalid embedding.')
    }
    return vector.length
  }

  /** Record the chosen model once the work already scheduled has finished. Search keeps using the
   *  indexed model until the rebuild completes (embedding-index-rebuild.ts). */
  async switchModel(id: string, dimensions = 384): Promise<void> {
    const save = async (): Promise<void> => {
      const { saveEmbeddingModelId } = await import('./embedding-model-choice')
      saveEmbeddingModelId(id, dimensions)
    }
    const result = this.queue.then(save, save)
    this.queue = result.catch(() => undefined)
    await result
  }

  /** One text's vector with DEFAULT_EMBEDDER: embed() for a single text. */
  async generateEmbedding(text: string, opts: { interactive?: boolean } = {}): Promise<number[]> {
    const [vector] = await this.embed([text], opts)
    return vector ?? []
  }

  /** Run `task` when no other is running, interactive requests first, then in arrival order. */
  private schedule<T>(task: () => Promise<T>, interactive: boolean): Promise<T> {
    if (interactive) this.lastInteractiveAt = Date.now()
    const result = new Promise<T>((resolve, reject) => {
      const start = (): void => {
        void task()
          .then(resolve, reject)
          .finally(() => {
            if (interactive) this.lastInteractiveAt = Date.now()
            this.running = false
            this.pump()
          })
      }
      const entry = { interactive, start }
      const firstBackground = interactive ? this.pending.findIndex((p) => !p.interactive) : -1
      if (firstBackground >= 0) this.pending.splice(firstBackground, 0, entry)
      else this.pending.push(entry)
      this.pump()
    })
    this.queue = Promise.allSettled([this.queue, result])
    return result
  }

  private pump(): void {
    if (this.running) return
    const next = this.pending.shift()
    if (!next) return
    this.running = true
    next.start()
  }

  /** Long jobs (a document ingest) hold the model loaded between their requests. */
  private holds = 0

  /**
   * Resolve once no interactive request has run for `quietMs`. Background indexing waits on this
   * before each batch, so a search never queues behind a batch that started between its query
   * vector and its rerank (a search makes both requests, a moment apart).
   */
  async whenQuiet(quietMs: number): Promise<void> {
    for (;;) {
      const wait = this.lastInteractiveAt + quietMs - Date.now()
      if (wait <= 0 && !this.pending.some((p) => p.interactive)) return
      await new Promise((resolve) => setTimeout(resolve, Math.max(wait, 100)))
    }
  }

  hold(): () => void {
    this.holds++
    let released = false
    return () => {
      if (released) return
      released = true
      this.holds--
      if (!this.holds && getResidencyMode('embeddings') === 'on-demand' && !this.running) {
        void this.schedule(() => this.withResidency(async () => undefined), false)
      }
    }
  }

  private async withResidency<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } finally {
      if (getResidencyMode('embeddings') === 'on-demand' && !this.holds) {
        await this.freeOgai()
        this.reportedDevice = null
      }
    }
  }

  /**
   * Vectors for passages of documents attached to chat, with the document model. Background work
   * unless `interactive` (a question is waiting on a query vector).
   */
  async embedDocumentTexts(
    texts: string[],
    opts: { interactive?: boolean; source?: string } = {}
  ): Promise<number[][]> {
    return this.embed(texts, {
      ...opts,
      model: DOCUMENT_EMBEDDER,
      source:
        opts.source ?? (texts.length === 1 ? 'Document question embedding' : 'Document indexing')
    })
  }

  /** Cross-encoder relevance of each passage to the query, same order. Someone is waiting on it. */
  async rerank(query: string, passages: string[]): Promise<number[]> {
    if (!passages.length) return []
    const chip = chosenChip()
    return withStorageDownload(() =>
      this.runModel(
        { query, passages: passages.length },
        async (log, file) => {
          const scores = await this.onOgai(DOCUMENT_RERANKER, file, log, () =>
            scoreOnOgai(file, query, passages, { chip, signal: this.closing.signal })
          )
          // The engine gives the model's raw score; the app's scores run from 0 to 1.
          return scores.map((score) => 1 / (1 + Math.exp(-score)))
        },
        true,
        DOCUMENT_RERANKER,
        RERANKER_WEIGHTS,
        'Document reranking'
      )
    )
  }

  private async runModel<T>(
    request: Record<string, unknown>,
    run: (log: AIRequestHandle, file: string) => Promise<T>,
    interactive: boolean,
    model: string,
    weights: readonly string[],
    source: string,
    metrics?: (result: T) => Record<string, number>
  ): Promise<T> {
    this.closing.signal.throwIfAborted()
    return recordAIRequest({ modality: 'embedding', source, model, request }, async (log) => {
      const file = await this.modelFile(model, weights)
      const result = await this.schedule(
        () =>
          this.withResidency(() => {
            this.closing.signal.throwIfAborted()
            return run(log, file)
          }),
        interactive
      )
      const takeover = this.reportedFallback
      const measured = metrics ? metrics(result) : undefined
      log.update({
        backend: this.reportedDevice ?? 'Unknown',
        ...(measured || takeover
          ? { metrics: { ...measured, ...(takeover ? { takeover } : {}) } }
          : {})
      })
      return result
    })
  }
}

export const embeddings = new EmbeddingService()
