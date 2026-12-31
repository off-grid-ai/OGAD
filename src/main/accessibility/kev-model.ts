// A Kev model, which picks one of any number of options. OGAI-E runs it: it fetches what the model runs on, picks the
// chip, asks it one thing at a time and starts it again when it stops.
import { OgaiError, type ReplyByType } from '@ogai/sdk'
import { getBackendPreference } from '../backend-preferences'
import { downloadModel, kevFolders } from '../models-manager'
import {
  chipName,
  kevStillToFetch,
  kevSupported,
  ogai,
  ogaiRunning,
  useCurrentEngines
} from '../ogai'
import { beginRuntimeBackend } from '../runtime-backends'

export class KevModel {
  private modelId: string | null = null
  private ready = false
  private loading: AbortController | null = null
  private record?: ReturnType<typeof beginRuntimeBackend>
  failureCode: 'missing' | 'startup' | 'out_of_memory' = 'startup'
  /** The chip it runs on, as the app names it. */
  backend: string | undefined

  get isRunning(): boolean {
    return this.ready
  }

  shouldBeRunning(): boolean {
    return this.ready
  }

  recordRequest(): void {
    this.record?.recordRequest()
  }

  async start(modelId: string): Promise<void> {
    this.failureCode = 'missing'
    const checkpoints = kevSupported() ? kevFolders(modelId) : null
    if (!checkpoints) throw new Error('The local Kev model or runtime is missing.')
    await this.fetchRuntime(modelId)
    this.failureCode = 'startup'
    this.modelId = modelId
    this.backend = undefined
    const record = (this.record = beginRuntimeBackend('decision', modelId))
    const loading = (this.loading = new AbortController())
    try {
      await useCurrentEngines()
      const ai = await ogai()
      const { signal } = loading
      await ai.pull(modelId, { recipe: 'kev', checkpoints }, { signal })
      const chosen = getBackendPreference('decision')
      const chip = chosen === 'auto' ? {} : { device: chosen, allow_fallbacks: true }
      const loaded = await ai.load(modelId, chip, { signal })
      signal.throwIfAborted()
      this.ready = true
      this.backend = chipName(loaded.device)
      record.ready(this.backend, undefined, loaded.fallback_from[0]?.reason)
    } catch (error) {
      if (error instanceof OgaiError && error.body?.error?.cause === 'out_of_memory')
        this.failureCode = 'out_of_memory'
      if (!loading.signal.aborted) record.fail(error)
      throw error
    } finally {
      if (this.loading === loading) this.loading = null
    }
  }

  /** A Kev model from before its runtime left the Mac app: it is fetched once, as a download of this model, so the
   *  Models screen and the downloads list show its progress. */
  private async fetchRuntime(modelId: string): Promise<void> {
    if (!kevStillToFetch()) return
    const { success, error } = await downloadModel(modelId)
    if (!success)
      throw new Error(`Kev's runtime could not be downloaded: ${error ?? 'unknown error'}`)
  }

  async label(
    question: string,
    labels: readonly string[],
    options: { text: string; signal?: AbortSignal }
  ): Promise<ReplyByType['label']> {
    const model = this.modelId!
    const reply = await (await ogai()).label(question, [...labels], { ...options, model })
    this.backend = chipName(reply.ran_on.device)
    return reply
  }

  async health(): Promise<boolean> {
    if (!this.ready || !ogaiRunning()) return false
    const loaded = await (await ogai()).loaded().catch(() => [])
    return loaded.some(({ model }) => model === this.modelId)
  }

  async stop(): Promise<void> {
    const { modelId } = this
    this.loading?.abort()
    this.record?.stop()
    this.modelId = null
    this.ready = false
    if (modelId && ogaiRunning()) await (await ogai()).unload(modelId)
  }
}
