// The one owner of a chat model that OGAI-E runs: whether it is starting, held, failed or freed. Restart, health,
// memory and team mode all read it here, as they read llama-server's own state.
import { GenerationFailure } from '../generation-failure'
import { ogai, ogaiAddress, ogaiRunning } from '../ogai'
import { engineConnection, type EngineModel } from './engine-model'
import type { RemoteTextModelConnection } from './remote-chat-types'

export class EngineChat {
  /** The model OGAI-E may be holding for chat. */
  private held: string | null = null
  private starting = 0
  private loading: { model: string; done: Promise<void> } | null = null
  private freeing: Promise<void> | null = null
  private failure: { model: string; message: string } | null = null

  /** Loads the model when it is not loaded, and says where it answers. */
  async connect(model: EngineModel): Promise<RemoteTextModelConnection> {
    // A model on its way out is gone before the next one comes in.
    await this.freeing?.catch(() => {})
    this.starting++
    try {
      if (!this.isReady(model.name)) await this.load(model)
      const { url, key } = await ogaiAddress()
      return { ...engineConnection(model), endpoint: `${url}/v1`, apiKey: key }
    } finally {
      this.starting--
    }
  }

  /** Two asks for the same model wait for one load. */
  private async load(model: EngineModel): Promise<void> {
    if (this.loading?.model === model.name) return this.loading.done
    await this.loading?.done.catch(() => {})
    const done = (async () => {
      try {
        const ai = await ogai()
        await ai.pull(model.name, { recipe: model.format, checkpoint: model.path })
        await ai.load(model.name)
        this.held = model.name
        this.failure = null
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const message = `${model.name} could not start: ${reason}`
        this.failure = { model: model.name, message }
        throw new GenerationFailure('engine_unavailable', message)
      }
    })()
    this.loading = { model: model.name, done }
    try {
      await done
    } finally {
      if (this.loading.done === done) this.loading = null
    }
  }

  /** Frees the memory its chat model holds. Everyone who asks waits for the same unload, and a failed one says so. */
  free(): Promise<void> {
    if (this.freeing) return this.freeing
    const model = this.held
    if (model === null) return Promise.resolve()
    this.freeing = (async () => {
      if (ogaiRunning()) await (await ogai()).unload(model)
      this.held = null
    })().finally(() => {
      this.freeing = null
    })
    return this.freeing
  }

  isReady(model: string): boolean {
    return this.held === model && ogaiRunning()
  }

  isStarting(): boolean {
    return this.starting > 0
  }

  /** Whether some model of chat's may be in OGAI-E's memory. */
  holds(): boolean {
    return this.held !== null && ogaiRunning()
  }

  lastError(model: string): string | null {
    return this.failure?.model === model ? this.failure.message : null
  }
}

export const engineChat = new EngineChat()
