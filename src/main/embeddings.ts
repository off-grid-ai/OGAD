import { withStorageDownload } from './model-storage-guard'
import { beginRuntimeBackend, providerLabel } from './runtime-backends'
import path from 'path'
import { existsSync } from 'fs'
import { clearHelperCrashes, forkHelper, type HelperProcess } from './onnx-host/utility-host'
import { chosenModelsDir, modelsDir } from './runtime-env'
import { modelReadDirectories } from './model-paths'
import { DEFAULT_EMBEDDER, DOCUMENT_EMBEDDER, DOCUMENT_RERANKER } from './embedding-models'
import { getResidencyMode } from './runtime-residency'
import { recordAIRequest, type AIRequestHandle } from './ai-request-log'
import type { EmbeddingRequest, EmbeddingResponse, EmbeddingWorkerInit } from './embeddings-worker'
import { writeDiagnosticLog } from './diagnostics-log'
import { onnxLadder } from './backend-facts'
import { qnnPluginPath } from './onnx-qnn'
import { mayUseEngineApi, onEngineApi } from './model-server/engine-api'

/**
 * The built worker, when there is one.
 *
 * Production and dev both run from out/main, where electron.vite.config.ts puts both entries side
 * by side. Running from SOURCE (tests) there is only the .ts, which a Worker cannot load - it gets
 * no TypeScript transform, so its own imports fail to resolve. Returning null there is deliberate:
 * the caller embeds in-process instead, using the same implementation.
 */
const SERVICE_NAME = 'offgrid-search'

/** The in-process path loads transformers.js only when there is no helper to run it. */
const core = (): Promise<typeof import('./embeddings-core')> => import('./embeddings-core')

export function builtWorkerEntry(): string | null {
  const built = path.join(__dirname, 'embeddings-worker.js')
  return existsSync(built) ? built : null
}

/**
 * Text -> vector, executed in a worker thread (see embeddings-worker.ts for why).
 *
 * Every embedding goes through embed(): memory records, document passages, /v1/embeddings, MCP and
 * tool routing. Requests are serialized onto one worker rather than issued concurrently, because
 * the ONNX runtime is already multi-threaded internally — firing several at once multiplies its
 * WASM threads and starves the UI, which is the behaviour this move exists to stop.
 */
class EmbeddingService {
  private worker: HelperProcess | null = null
  private nextId = 1
  private readonly waiting = new Map<
    number,
    {
      resolve: (response: EmbeddingResponse) => void
      reject: (e: Error) => void
      log: AIRequestHandle
    }
  >()
  /** Settles once every request scheduled so far has finished; shutdown waits on it. */
  private queue: Promise<unknown> = Promise.resolve()
  /** Requests waiting for the worker, one at a time. Interactive ones (a search someone is waiting
   *  on) go ahead of background indexing, which can queue hundreds. */
  private readonly pending: { interactive: boolean; start: () => void }[] = []
  private running = false
  /** When the last interactive request was scheduled or finished (ms epoch). */
  private lastInteractiveAt = 0
  private reportedDevice: string | null = null
  /** Why the last answer ran on its device and not an earlier one on the ladder (the NPU did not start). */
  private reportedFallback: string | undefined
  private shuttingDown = false

  /** Stop the worker before Electron destroys its Node environment, including a cold model load. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const worker = this.worker
    this.worker = null
    if (worker) {
      for (const pending of this.waiting.values()) {
        pending.reject(new Error('Embedding runtime is shutting down.'))
      }
      this.waiting.clear()
      await worker.terminate()
    }
    // Queued requests see shuttingDown and cannot start another worker. The source-only
    // fallback has no worker to terminate, so let its active inference finish before disposal.
    await this.queue
    if (!worker) await (await core()).disposeEmbeddingModel()
    this.reportedDevice = null
  }

  private spawn(entry: string): HelperProcess {
    if (this.worker) return this.worker
    // Built entries sit side by side in out/main (electron.vite.config.ts), but tests and any
    // run-from-source context have only the .ts next to this file. Resolve whichever EXISTS rather
    // than assuming the built layout: assuming it made every embedding fail outside a packaged
    // build, which silently demoted vector search to the FTS fallback instead of erroring.
    const backendState = beginRuntimeBackend('embeddings', DEFAULT_EMBEDDER.model)
    let worker: HelperProcess
    try {
      worker = forkHelper(
        entry,
        {
          modelsDir: modelsDir(),
          chosenModelsDir: chosenModelsDir(),
          modelReadDirectories: modelReadDirectories(),
          devices: onnxLadder('embeddings'),
          qnnPluginPath: qnnPluginPath() ?? undefined
        } satisfies EmbeddingWorkerInit,
        { serviceName: SERVICE_NAME, label: 'Search' }
      )
    } catch (error) {
      backendState.fail(error)
      throw error
    }
    worker.on('message', (response: EmbeddingResponse) => {
      if (response.ready && response.device) {
        backendState.ready(providerLabel(response.device), undefined, response.fallbackReason)
        this.reportedDevice = response.device
        return
      }
      const pending = this.waiting.get(response.id)
      if (!pending) return
      this.waiting.delete(response.id)
      backendState.recordRequest(pending.log)
      if (response.device) this.reportedFallback = response.fallbackReason
      if (response.device && response.device !== this.reportedDevice) {
        this.reportedDevice = response.device
        writeDiagnosticLog('embeddings', 'runtime.ready', {
          backend: 'onnxruntime',
          device: response.device
        })
      }
      if (response.error) pending.reject(new Error(response.error))
      else pending.resolve(response)
    })
    // A dead worker must not strand callers, and the next request should get a fresh one.
    const fail = (error: Error): void => {
      backendState.fail(error)
      if (this.worker !== worker) return
      this.reportedDevice = null
      this.worker = null
      for (const [, pending] of this.waiting) pending.reject(error)
      this.waiting.clear()
    }
    worker.on('exit', (code) => {
      if (this.worker !== worker) {
        backendState.stop()
        return
      }
      this.reportedDevice = null
      if (code !== 0) fail(new Error(`The search helper stopped (exit code ${code}).`))
      else {
        backendState.stop()
        this.worker = null
      }
    })
    this.worker = worker
    return worker
  }

  /** True while a search helper process is running. */
  get isRunning(): boolean {
    return this.worker !== null
  }

  /** Start the next request on a fresh helper with the current backend choice and environment,
   *  after the requests already scheduled finish. */
  async restart(): Promise<void> {
    clearHelperCrashes(SERVICE_NAME)
    await this.queue.catch(() => {})
    const worker = this.worker
    this.worker = null
    this.reportedDevice = null
    if (worker) await worker.terminate()
  }

  /** Kept for callers that want to pay the model load cost up front. */
  async init(): Promise<void> {
    await this.generateEmbedding('')
  }

  /**
   * Vectors for `texts`: the one embedding path. `model` is a sentence embedder from
   * embeddings-core's EMBEDDERS (DEFAULT_EMBEDDER when omitted). `interactive`: someone is waiting
   * on it (a search), so it runs before background indexing that is already queued.
   */
  async embed(
    texts: string[],
    opts: { model?: string; interactive?: boolean; source?: string } = {}
  ): Promise<number[][]> {
    const vectors = await this.embedOnce(texts, opts)
    // The CUDA check at launch waits for the search model; once an embedding has run, the model is on
    // disk, so a check still owed runs now and moves voice and search onto CUDA when it passes.
    if (process.platform === 'win32' && texts.length) {
      void import('./onnx-host/onnx-cuda-probe')
        .then((probe) => (probe.probeOwed() ? probe.probeOnnxCudaAndRestart() : false))
        .catch((error: unknown) => console.warn('[ONNX] CUDA check failed to run', error))
    }
    return vectors
  }

  private async embedOnce(
    texts: string[],
    opts: { model?: string; interactive?: boolean; source?: string }
  ): Promise<number[][]> {
    if (!texts.length) return []
    const model = opts.model ?? DEFAULT_EMBEDDER.model
    // Read here, in the request: a /v1/run plan (device "npu") sets the ladder for this request only.
    const devices = onnxLadder('embeddings')
    const source =
      opts.source ??
      (texts.length > 1 ? 'Embedding batch' : texts[0] ? 'Embedding' : 'Embedding warm-up')
    let ran: string | undefined
    const allowed = mayUseEngineApi() && texts.every((text) => text.trim())
    // A cold worker may download its model while handling its first request.
    return withStorageDownload(() =>
      this.runModel(
        texts.length === 1
          ? { text: texts[0], pooling: 'mean', normalize: true }
          : { passages: texts.length, characters: texts.reduce((sum, t) => sum + t.length, 0) },
        (entry, log) => {
          const own = (): Promise<number[][]> =>
            // No built worker means we are running from source. Embed here rather than failing: a
            // failed embedding silently demotes every search to keyword only, which is a far worse
            // outcome than briefly holding this thread in a context that has no UI to block.
            entry
              ? this.post({ id: this.nextId++, texts, model, devices }, entry, log).then(
                  (r) => r.vectors ?? []
                )
              : core().then(({ embedTexts }) =>
                  embedTexts(
                    texts,
                    model,
                    modelsDir(),
                    (device, reason) => {
                      this.reportedDevice = device
                      beginRuntimeBackend('embeddings', model).ready(
                        providerLabel(device),
                        undefined,
                        reason
                      )
                    },
                    onnxLadder('embeddings'),
                    modelReadDirectories()
                  )
                )
          return onEngineApi({
            type: 'embed',
            allowed,
            model: { id: model },
            body: (id) => ({
              contentType: 'application/json',
              body: JSON.stringify({ model: id, input: texts, truncate: true })
            }),
            read: ({ body, backend }) => {
              const { data } = JSON.parse(body.toString('utf8')) as {
                data: { index: number; embedding: number[] }[]
              }
              if (data.length !== texts.length)
                throw new Error('Some texts came back without a vector.')
              ran = backend
              return data.sort((a, b) => a.index - b.index).map(({ embedding }) => embedding)
            },
            own
          })
        },
        opts.interactive === true,
        model,
        source,
        (vectors) => ({ dimensions: vectors[0]?.length ?? 0 }),
        () => ran
      )
    )
  }

  /** Load a candidate model and check one vector. The helper keeps a pipeline per model, so a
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

  /** Run `task` when the worker is free, interactive requests first, then in arrival order. */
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

  private post(
    request: EmbeddingRequest,
    entry: string,
    log: AIRequestHandle
  ): Promise<EmbeddingResponse> {
    return new Promise<EmbeddingResponse>((resolve, reject) => {
      const worker = this.spawn(entry)
      this.waiting.set(request.id, { resolve, reject, log })
      worker.postMessage(request)
    })
  }

  /** Long jobs (a document ingest) hold the model loaded between their requests. */
  private holds = 0

  /** Keep the worker and models loaded until the returned release is called, even on demand. */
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
        const worker = this.worker
        this.worker = null
        if (worker) await worker.terminate()
        else await (await core()).disposeEmbeddingModel()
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
    let ran: string | undefined
    const devices = onnxLadder('embeddings')
    const allowed = mayUseEngineApi()
    return withStorageDownload(() =>
      this.runModel(
        { query, passages: passages.length },
        (entry, log) =>
          onEngineApi({
            type: 'embed',
            allowed,
            model: { id: DOCUMENT_RERANKER },
            body: (model) => ({
              contentType: 'application/json',
              route: '/api/v1/rerank',
              body: JSON.stringify({ model, query, documents: passages, truncate: true })
            }),
            read: ({ body, backend }) => {
              const { results } = JSON.parse(body.toString('utf8')) as {
                results: { index: number; relevance_score: number }[]
              }
              if (results.length !== passages.length)
                throw new Error('Some passages came back without a score.')
              ran = backend
              // The engine gives the model's raw score; the app's scores run from 0 to 1.
              return results
                .sort((a, b) => a.index - b.index)
                .map((result) => 1 / (1 + Math.exp(-result.relevance_score)))
            },
            own: () =>
              entry
                ? this.post(
                    { id: this.nextId++, texts: passages, rerankQuery: query, devices },
                    entry,
                    log
                  ).then((r) => r.scores ?? [])
                : core().then(({ rerankPassages }) =>
                    rerankPassages(
                      query,
                      passages,
                      modelsDir(),
                      onnxLadder('embeddings'),
                      modelReadDirectories()
                    )
                  )
          }),
        true,
        DOCUMENT_RERANKER,
        'Document reranking',
        undefined,
        () => ran
      )
    )
  }

  private async runModel<T>(
    request: Record<string, unknown>,
    run: (entry: string | null, log: AIRequestHandle) => Promise<T>,
    interactive: boolean,
    model: string,
    source: string,
    metrics?: (result: T) => Record<string, number>,
    /** The API's backend, when it did the work. */
    ranOn?: () => string | undefined
  ): Promise<T> {
    if (this.shuttingDown) throw new Error('Embedding runtime is shutting down.')
    return recordAIRequest({ modality: 'embedding', source, model, request }, async (log) => {
      const result = await this.schedule(
        () =>
          this.withResidency(() => {
            if (this.shuttingDown) throw new Error('Embedding runtime is shutting down.')
            return run(builtWorkerEntry(), log)
          }),
        interactive
      )
      const api = ranOn?.()
      const takeover = api ? undefined : this.reportedFallback
      const measured = metrics ? metrics(result) : undefined
      log.update({
        backend: api ?? this.reportedDevice ?? 'Unknown',
        ...(measured || takeover
          ? { metrics: { ...measured, ...(takeover ? { takeover } : {}) } }
          : {})
      })
      return result
    })
  }
}

export const embeddings = new EmbeddingService()
