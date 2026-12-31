import fs from 'node:fs'
import path from 'node:path'
import type { LoadSettings } from '@ogai/sdk'
import { Mutex } from 'async-mutex'
import { prepareModelMemory, registerModelEvictor } from '../model-memory'
import type { RemoteTextModelConnection } from '../llm/remote-chat'
import { resolveComputerUseModelArtifact } from '../models-manager'
import { llm } from '../llm'
import { readGgufMtpSupport } from '../models/gguf-metadata'
import { MTP_COMPANIONS } from '../models/catalog-logic'
import { SpecialistModel, type SpecialistFiles } from '../llm/specialist-model'

/** The model that finds things on the screen, kept in memory between requests. */
export class GrounderRuntime {
  private modelId: string | null = null
  private readonly mutex = new Mutex()
  private draftsKey = ''
  /** How it writes ahead, when the person turned that on and the model can. */
  private drafts: LoadSettings['speculative']
  private readonly runtime = new SpecialistModel({
    id: 'grounding',
    label: 'Grounding',
    files: () => this.files(),
    settings: () => ({
      context: 16_384,
      kv_cache: 'q8_0',
      flash_attention: true,
      batch: 1_024,
      // A team's clients can each ground at once.
      parallel: llm.gatewayMode() === 'team' ? 'auto' : 1,
      ...(this.drafts ? { speculative: this.drafts } : {})
    })
  })

  get running(): boolean {
    return this.runtime.isRunning
  }
  health(): Promise<boolean> {
    return this.runtime.health()
  }
  restart(): Promise<void> {
    return this.runtime.restart()
  }
  shouldBeRunning(): boolean {
    return this.runtime.shouldBeRunning()
  }

  async connection(modelId: string): Promise<RemoteTextModelConnection> {
    await prepareModelMemory('grounding')
    return this.mutex.runExclusive(async () => {
      const { speculativeDecoding, speculativeDraftMax = 0 } = llm.getSettings()
      const draftsKey = `${speculativeDecoding}:${speculativeDraftMax}`
      if (this.modelId !== modelId || this.draftsKey !== draftsKey) {
        await this.shutdown()
        this.modelId = modelId
        this.draftsKey = draftsKey
      }
      await this.runtime.start()
      this.runtime.recordRequest()
      const { port, base, key = '', model = modelId } = await this.runtime.address()
      return {
        id: `local-grounder:${modelId}`,
        name: 'Local grounding specialist',
        provider: 'custom',
        endpoint: `http://127.0.0.1:${port}${base}`,
        model,
        computeBackend: this.runtime.backend,
        apiKey: key
      }
    })
  }

  private async files(): Promise<SpecialistFiles> {
    const model = this.modelId!
    const artifact = await resolveComputerUseModelArtifact(model)
    if (!artifact) throw new Error('The selected grounding model is not installed.')
    const { primaryPath, projectorPath } = artifact
    const companion = MTP_COMPANIONS['bartowski/tencent_UI-Mate-9B-GGUF+MTP']
    const companionPath = path.join(path.dirname(primaryPath), companion.name)
    const hasCompanion =
      /^tencent_UI-Mate-9B-(?:Q|IQ)[A-Z0-9_]+(?:\+MTP)?\.gguf$/i.test(path.basename(primaryPath)) &&
      readGgufMtpSupport(companionPath, fs, undefined, companion.sizeBytes)
    const { speculativeDecoding, speculativeDraftMax: max } = llm.getSettings()
    this.drafts =
      speculativeDecoding === 'mtp' && (hasCompanion || readGgufMtpSupport(primaryPath, fs))
        ? {
            kind: 'mtp',
            ...(max ? { max } : {}),
            ...(hasCompanion ? { model: companionPath } : {})
          }
        : undefined
    return { model, path: primaryPath, ...(projectorPath ? { projector: projectorPath } : {}) }
  }

  async shutdown(): Promise<void> {
    await this.runtime.stop()
    this.modelId = null
  }
}

export const grounderRuntime = new GrounderRuntime()
registerModelEvictor('grounding', () => grounderRuntime.shutdown())
