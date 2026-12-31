import { randomUUID } from 'node:crypto'
import { generatedImageMetadataJson } from '@offgrid/sync'
import type { ChatHome } from '@offgrid/sync'
import {
  type ImageGenerationJobContract,
  type ImageGenerationPipelineUpdateContract,
  type ImageGenerationRequestContract,
  type ImageGenerationResultContract
} from '../../shared/image-generation-contract'
import {
  cancelImageGen,
  generateImage,
  preserveGeneratedImageSource,
  saveGeneratedImageScope,
  type ImageGenOutput
} from '../imagegen'
import type { GeneratedImageSidecar } from './gallery-sidecar'
import { noteGeneratedImageMessage, shareGeneratedImage } from './generated-image-share'

export type ImageGenerationJobRequest = ImageGenerationRequestContract & {
  conversationId?: string
  /** The durable assistant message this image will hang under. */
  messageId?: string
  projectId?: string | null
}

type JobListener = (snapshot: ImageGenerationJobContract) => void
type ConversationListener = (conversationId: string) => void

export class ImageGenerationPersistenceError extends Error {
  readonly code = 'IMAGE_GENERATION_PERSISTENCE_FAILED'

  constructor(
    readonly syncId: string,
    readonly imagePath: string,
    options: { cause: unknown }
  ) {
    super('The generated image could not be committed to the image library.', options)
    this.name = 'ImageGenerationPersistenceError'
  }
}

/** A finished image, and the name it answers to on every device. */
export type ImageGenerationResult = ImageGenerationResultContract

export interface ImageGenerationRuntime {
  generate(
    request: ImageGenerationJobRequest,
    onUpdate: (update: ImageGenerationPipelineUpdateContract) => void,
    signal: AbortSignal
  ): Promise<ImageGenOutput>
  cancel(): boolean
  /** The scope, not the whole request: the sidecar owns these facts and nothing else here. */
  saveScope(path: string, facts: GeneratedImageSidecar): void
  /** Offer the finished image to the mesh, described from the sidecar. */
  share(path: string): boolean
  /** Record the message the image hangs under, and offer it again with that link. */
  noteMessage(path: string, shownIn: ChatHome): boolean
  /** Keep the app's own copy of the image this generation was based on. */
  preserveSource(syncId: string, sourcePath: string): string | null
}

const nativeImageGenerationRuntime: ImageGenerationRuntime = {
  generate: (request, onUpdate, signal) => generateImage(request, onUpdate, signal),
  cancel: () => cancelImageGen(),
  saveScope: (path, facts) => saveGeneratedImageScope(path, facts),
  share: (path) => shareGeneratedImage(path),
  noteMessage: (path, shownIn) => noteGeneratedImageMessage({ ...shownIn, imagePath: path }),
  preserveSource: (syncId, sourcePath) => preserveGeneratedImageSource(syncId, sourcePath)
}

const idleSnapshot = (): ImageGenerationJobContract => ({
  id: null,
  phase: 'idle',
  conversationId: null,
  projectId: null,
  stage: null,
  enhancedPrompt: '',
  progress: null,
  outputPath: null,
  error: null,
  startedAt: null,
  finishedAt: null
})

/** Main-process owner for renderer-started image jobs. The native runtime remains
 * in imagegen.ts; this service adds durable identity/observation across renderer
 * navigation without introducing a second generation state machine. */
export class ImageGenerationJobService {
  private snapshot: ImageGenerationJobContract = idleSnapshot()
  private active = false
  private messageId: string | null = null
  /** Stops the job from its first moment, while its wording is improved and no engine runs yet. */
  private stop = new AbortController()
  private readonly listeners = new Set<JobListener>()
  private readonly conversationListeners = new Set<ConversationListener>()

  constructor(private readonly runtime: ImageGenerationRuntime = nativeImageGenerationRuntime) {}

  status(): ImageGenerationJobContract {
    return { ...this.snapshot, progress: this.snapshot.progress && { ...this.snapshot.progress } }
  }

  onChange(listener: JobListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onConversationUpdated(listener: ConversationListener): () => void {
    this.conversationListeners.add(listener)
    return () => this.conversationListeners.delete(listener)
  }

  /** Reject before a caller reserves related state for a job this service cannot accept. */
  assertCanStart(): void {
    if (this.active) {
      throw new Error('An image is already generating - please wait for it to finish.')
    }
  }

  async start(request: ImageGenerationJobRequest): Promise<ImageGenerationResult> {
    this.assertCanStart()
    this.active = true
    this.messageId = request.messageId ?? null
    this.stop = new AbortController()
    const id = randomUUID()
    this.snapshot = {
      id,
      phase: 'running',
      conversationId: request.conversationId ?? null,
      projectId: request.projectId ?? null,
      stage: 'enhancing',
      enhancedPrompt: '',
      progress: null,
      outputPath: null,
      error: null,
      startedAt: Date.now(),
      finishedAt: null
    }
    this.publish()
    console.log(
      `[image-job] ${JSON.stringify({
        event: 'started',
        id,
        conversationId: this.snapshot.conversationId,
        projectId: this.snapshot.projectId
      })}`
    )

    try {
      // Own the source before the native process starts, then use that exact copy
      // for both generation and provenance. This prevents a temporary upload from
      // disappearing between prompt enhancement, Qwen's `-r` edit input, and the
      // sidecar write after a long generation.
      const keptSource = request.initImage
        ? this.runtime.preserveSource(id, request.initImage)
        : null
      if (request.initImage && !keptSource) {
        throw new Error('The init image could not be prepared for image-to-image generation.')
      }
      const generationRequest = keptSource ? { ...request, initImage: keptSource } : request
      const result = await this.runtime.generate(
        generationRequest,
        (update) => this.update(id, update),
        this.stop.signal
      )
      // Always, not only inside a chat. The syncId is what this image is called on the mesh, so an
      // image made from the tool loop or the gateway needs one exactly as much as one made in a
      // conversation; without it the gallery and the file record name the same picture differently.
      // Kept BEFORE the facts are written, so the record names a copy this app owns rather than a
      // path on the user's disk that can be moved the moment the generation ends.
      if (!result.path) {
        throw new ImageGenerationPersistenceError(id, '', {
          cause: new Error('The native image runtime did not return an owned output path.')
        })
      }
      try {
        this.runtime.saveScope(result.path, {
          syncId: id,
          ...(keptSource ? { initImage: keptSource } : {}),
          ...(request.conversationId ? { conversationId: request.conversationId } : {}),
          ...(request.messageId ? { messageId: request.messageId } : {}),
          projectId: request.projectId ?? null,
          createdAt: new Date(this.snapshot.startedAt ?? Date.now()).toISOString(),
          ...((result.width ?? request.width) ? { width: result.width ?? request.width } : {}),
          ...((result.height ?? request.height) ? { height: result.height ?? request.height } : {}),
          metadataJson: generatedImageMetadataJson({
            prompt: result.prompt,
            ...(request.negativePrompt === undefined
              ? {}
              : { negativePrompt: request.negativePrompt }),
            ...((result.steps ?? request.steps) === undefined
              ? {}
              : { steps: result.steps ?? request.steps }),
            seed: result.seed,
            modelId: result.model
          })
        })
      } catch (cause) {
        throw new ImageGenerationPersistenceError(id, result.path, { cause })
      }
      const hasReservedMessageAssociation = Boolean(request.conversationId && request.messageId)
      if (hasReservedMessageAssociation && !this.runtime.share(result.path)) {
        throw new ImageGenerationPersistenceError(id, result.path, {
          cause: new Error('The committed generated image could not be described for sharing.')
        })
      }
      const finishedAt = Date.now()
      const durationMs = Math.max(0, finishedAt - (this.snapshot.startedAt ?? finishedAt))
      this.snapshot = {
        ...this.snapshot,
        phase: 'succeeded',
        stage: null,
        outputPath: result.path,
        progress: null,
        finishedAt
      }
      this.publish()
      console.log(`[image-job] ${JSON.stringify({ event: 'succeeded', id, path: result.path })}`)
      return { ...result, syncId: id, durationMs }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const cancelled = this.snapshot.id === id && this.snapshot.phase === 'cancelled'
      this.snapshot = {
        ...this.snapshot,
        phase: cancelled ? 'cancelled' : 'failed',
        stage: null,
        error: message,
        progress: null,
        finishedAt: Date.now()
      }
      this.publish()
      console.error(
        `[image-job] ${JSON.stringify({ event: this.snapshot.phase, id, error: message })}`
      )
      throw error
    } finally {
      this.active = false
    }
  }

  cancel(): boolean {
    if (this.snapshot.phase !== 'running') return false
    const { stage } = this.snapshot
    const drawing = stage !== 'enhancing' && stage !== 'preparing'
    if (!this.runtime.cancel() && drawing) return false
    this.stop.abort()
    this.snapshot = {
      ...this.snapshot,
      phase: 'cancelled',
      stage: null,
      progress: null,
      finishedAt: Date.now()
    }
    this.publish()
    return true
  }

  /**
   * Called only after the renderer has persisted the generated assistant message.
   * A remounted Chat observes this and refreshes the conversation from SQLite.
   *
   * The image was already offered with the stable message id reserved at the start of the turn.
   * `noteMessage` confirms the final persisted association. The generated-image owner treats this as
   * an idempotent acknowledgement, so it does not publish or transfer the same image a second time.
   */
  acknowledgeConversation(conversationId: string, messageId?: string): boolean {
    if (
      !conversationId ||
      this.snapshot.phase !== 'succeeded' ||
      this.snapshot.conversationId !== conversationId
    )
      return false
    const syncId = this.snapshot.id
    if (!syncId) return false
    if (!this.messageId && !messageId) return false
    if (messageId && this.snapshot.outputPath) {
      try {
        if (!this.runtime.noteMessage(this.snapshot.outputPath, { conversationId, messageId })) {
          throw new Error('The generated image could not be linked to its conversation message.')
        }
      } catch (cause) {
        throw new ImageGenerationPersistenceError(syncId, this.snapshot.outputPath, { cause })
      }
    }
    for (const listener of this.conversationListeners) {
      try {
        listener(conversationId)
      } catch (error) {
        console.error(
          `[image-job] ${JSON.stringify({
            event: 'conversation-observer-failed',
            conversationId,
            error: error instanceof Error ? error.message : String(error)
          })}`
        )
      }
    }
    return true
  }

  private update(id: string, update: ImageGenerationPipelineUpdateContract): void {
    if (this.snapshot.id !== id || this.snapshot.phase !== 'running') return
    this.snapshot = {
      ...this.snapshot,
      stage: update.stage,
      ...(update.enhancedPrompt === undefined ? {} : { enhancedPrompt: update.enhancedPrompt }),
      progress: update.progress === undefined ? this.snapshot.progress : update.progress
    }
    this.publish()
  }

  private publish(): void {
    const snapshot = this.status()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        console.error(
          `[image-job] ${JSON.stringify({
            event: 'observer-failed',
            id: snapshot.id,
            error: error instanceof Error ? error.message : String(error)
          })}`
        )
      }
    }
  }
}

export const imageGenerationJobs = new ImageGenerationJobService()
