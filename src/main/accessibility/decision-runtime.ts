import { Mutex } from 'async-mutex'
import { currentAIRequest } from '../ai-request-log'
import { SpecialistModel } from '../llm/specialist-model'
import { optionDecision, type OptionDecision } from '../llm/option-decision'
import { prepareModelMemory, registerModelEvictor } from '../model-memory'
import { isKevModel, resolveComputerUseModelArtifact } from '../models-manager'
import { KevModel } from './kev-model'
import type { GatewayMode } from '@offgrid/models'

/** Where the gateway mode is read from; the gateway sets it when it starts (single until then). */
let gatewayModeSource: () => GatewayMode = () => 'single'
export function setDecisionGatewayModeSource(source: () => GatewayMode): void {
  gatewayModeSource = source
}

const DECIDER_CONTEXT_SIZE = 16_384

export interface DecisionRuntimeTiming {
  coldStartMs: number
  warmDecisionMs: number[]
}

export class DecisionRuntimeError extends Error {
  constructor(
    message: string,
    readonly code: 'missing' | 'startup' | 'out_of_memory'
  ) {
    super(message)
    this.name = 'DecisionRuntimeError'
  }
}

export class DecisionRuntime {
  memoryEvicted = false
  private readonly mutex = new Mutex()
  private startPromise: Promise<void> | null = null
  private modelId: string | null = null
  private readonly kev = new KevModel()
  private readonly decider = new SpecialistModel({
    id: 'decision',
    label: 'Decision',
    files: async () => {
      const model = this.modelId!
      const artifact = await resolveComputerUseModelArtifact(model)
      if (!artifact)
        throw new DecisionRuntimeError('The selected Decision model is not installed.', 'missing')
      const { primaryPath, projectorPath } = artifact
      return { model, path: primaryPath, ...(projectorPath ? { projector: projectorPath } : {}) }
    },
    settings: () => ({
      context: DECIDER_CONTEXT_SIZE,
      kv_cache: 'q8_0',
      flash_attention: true,
      batch: 128,
      // A team's decisions can run at once.
      parallel: gatewayModeSource() === 'team' ? 'auto' : 1
    })
  })
  readonly timing: DecisionRuntimeTiming = { coldStartMs: 0, warmDecisionMs: [] }

  get activeModelId(): string | null {
    return this.modelId
  }

  private get runtime(): KevModel | SpecialistModel {
    return isKevModel(this.modelId) ? this.kev : this.decider
  }

  get running(): boolean {
    return this.runtime.isRunning
  }

  async start(modelId: string): Promise<void> {
    if (this.running && this.modelId === modelId) return
    if (this.startPromise !== null) return this.startPromise
    this.startPromise = this.startInternal(modelId).finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async startInternal(modelId: string): Promise<void> {
    await prepareModelMemory('decision')
    this.memoryEvicted = false
    // The Decider that was stopped by itself comes back in place; another model takes the memory of the last one.
    if (this.modelId !== modelId || isKevModel(modelId)) await this.shutdown()
    this.modelId = modelId
    const startedAt = Date.now()
    try {
      await this.runtime.start(modelId)
      this.timing.coldStartMs = Date.now() - startedAt
    } catch (error) {
      if (error instanceof DecisionRuntimeError) throw error
      const { failureCode } = this.runtime
      if (isKevModel(modelId)) await this.shutdown()
      throw new DecisionRuntimeError(
        error instanceof Error ? error.message : 'The Decision runtime did not start.',
        failureCode === 'out_of_memory' || failureCode === 'missing' ? failureCode : 'startup'
      )
    }
  }

  async decide(
    context: string,
    question: string,
    options: readonly string[],
    signal?: AbortSignal,
    /** Team gateway mode: the Decider answers several at once, so decisions need not wait for each other.
     *  Kev still runs one forward pass at a time. */
    shared = false
  ): Promise<OptionDecision> {
    if (!this.running)
      throw new DecisionRuntimeError('The Decision runtime is not running.', 'startup')
    const { runtime } = this
    const run = async (): Promise<OptionDecision> => {
      runtime.recordRequest()
      const startedAt = Date.now()
      currentAIRequest()?.update({
        model: this.modelId ?? undefined,
        backend: runtime.backend ?? 'Unknown',
        effectiveRequest: { context, question, options }
      })
      const reply = await runtime.label(question, options, { text: context, signal })
      currentAIRequest()?.update({ response: reply })
      this.timing.warmDecisionMs.push(Date.now() - startedAt)
      if (this.timing.warmDecisionMs.length > 200) this.timing.warmDecisionMs.shift()
      return optionDecision(reply, options)
    }
    return shared && !isKevModel(this.modelId) ? run() : this.mutex.runExclusive(run)
  }

  health(): Promise<boolean> {
    return this.runtime.health()
  }

  shouldBeRunning(): boolean {
    return this.runtime.shouldBeRunning()
  }

  async restart(): Promise<void> {
    const { modelId } = this
    if (!modelId || !isKevModel(modelId)) return this.decider.restart()
    await this.shutdown()
    await this.start(modelId)
  }

  async shutdown(): Promise<void> {
    this.modelId = null
    await Promise.all([this.kev.stop(), this.decider.stop()])
  }
}

export const decisionRuntime = new DecisionRuntime()
registerModelEvictor('decision', async () => {
  if (decisionRuntime.running || decisionRuntime.shouldBeRunning()) {
    decisionRuntime.memoryEvicted = true
    await decisionRuntime.shutdown()
  }
})
