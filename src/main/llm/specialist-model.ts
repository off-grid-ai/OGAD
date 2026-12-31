// The screen's own models, pointing and deciding, each kept in memory beside the chat model and run through OGAI-E.
// OGAI-E picks the chip and runs the model; this says when it should be there, and brings it back when it stops.
import type { LoadSettings, ReplyByType } from '@ogai/sdk'
import { demoteBackend, nativeLadder, type NativeStep } from '../backend-facts'
import { getBackendPreference } from '../backend-preferences'
import { chipName } from '../ogai'
import { ogaiEngineDir } from '../runtime-env'
import { beginRuntimeBackend } from '../runtime-backends'
import { OgaiServer, type ChatModelFiles, type LoadedAt } from './ogai-server'
import type { EngineStop } from './ogai-server'

export interface SpecialistFiles extends ChatModelFiles {
  /** The model as the person knows it. */
  model: string
}

interface Options {
  id: 'grounding' | 'decision'
  label: string
  files(): Promise<SpecialistFiles>
  settings(): LoadSettings
}

const WINDOW_MS = 120_000
const MOST_RESTARTS = 3
const LIMIT_REASON = 'Stopped repeatedly. Automatic restart limit reached.'
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export class SpecialistModel {
  private readonly server = new OgaiServer({
    stopped: (stop) => this.onStopped(stop),
    deviceFault: () => this.onDeviceFault(),
    changed: () => {}
  })
  private pending: Promise<void> | null = null
  private wanted = false
  /** Moves on with every stop, so a start from before it ends quietly. */
  private generation = 0
  private ready = false
  /** When it was last brought back, to stop trying one that keeps stopping. */
  private restarts: number[] = []
  private faults: { chip: string; at: number }[] = []
  private chip = ''
  private lastStop: string | undefined
  private record?: ReturnType<typeof beginRuntimeBackend>
  failureCode: string | undefined
  /** The chip it runs on, as the app names it. */
  backend: string | undefined

  constructor(private readonly options: Options) {}

  get isRunning(): boolean {
    return this.ready
  }

  shouldBeRunning(): boolean {
    return this.wanted
  }

  recordRequest(): void {
    this.record?.recordRequest()
  }

  async health(): Promise<boolean> {
    return this.ready && this.server.healthy()
  }

  /** Where it answers over HTTP. */
  async address(): Promise<LoadedAt> {
    const at = await this.server.address()
    if (!at) throw new Error(`The ${this.options.label} model is not running.`)
    return at
  }

  /** Its pick among `labels`. OGAI-E takes up to a second to say an engine died, so a request that fails because of it
   *  brings the model back and is asked once more. */
  async label(
    question: string,
    labels: readonly string[],
    options: { text: string; signal?: AbortSignal }
  ): Promise<ReplyByType['label']> {
    const { signal } = options
    const ask = (): Promise<ReplyByType['label']> => this.server.label(question, labels, options)
    try {
      return await ask()
    } catch (error) {
      if (signal?.aborted || !this.wanted || (await this.health())) throw error
      if (this.ready) {
        this.ready = false
        this.restarts.push(Date.now())
        await this.server.terminate()
      }
      await this.start()
      return ask()
    }
  }

  start(): Promise<void> {
    if (this.pending) return this.pending
    if (this.ready) return Promise.resolve()
    this.wanted = true
    const pending = this.load(this.generation).finally(() => {
      if (this.pending === pending) this.pending = null
    })
    this.pending = pending
    return pending
  }

  async stop(): Promise<void> {
    this.wanted = false
    this.generation++
    this.ready = false
    this.pending = null
    this.restarts = []
    this.lastStop = undefined
    this.record?.stop()
    await this.server.terminate()
  }

  async restart(): Promise<void> {
    if (!this.wanted) return
    await this.stop()
    await this.start()
  }

  private isWanted(generation: number): boolean {
    return this.wanted && generation === this.generation
  }

  private assertWanted(generation: number): void {
    if (!this.isWanted(generation)) throw new Error(`${this.options.label} stopped.`)
  }

  private async load(generation: number): Promise<void> {
    const { id, label } = this.options
    this.failureCode = undefined
    this.record = beginRuntimeBackend(id, label)
    try {
      const { model, ...files } = await this.options.files()
      this.assertWanted(generation)
      const record = (this.record = beginRuntimeBackend(id, model))
      if (!ogaiEngineDir()) throw new Error(`The bundled ${label} engine is missing.`)
      const settings = { ...this.options.settings(), ...(await this.chipFor()) }
      this.assertWanted(generation)
      const loaded = await this.server.start(files, settings)
      this.assertWanted(generation)
      if (!loaded) {
        const failure = this.server.loadFailure()
        this.failureCode = failure?.code ?? 'startup'
        throw new Error(failure?.reason ?? `The ${label} model could not load.`)
      }
      this.chip = loaded.device
      this.backend = chipName(loaded.device)
      this.ready = true
      record.ready(this.backend, undefined, loaded.skipped.join(' ') || this.lastStop || undefined)
      this.lastStop = undefined
    } catch (error) {
      if (generation === this.generation) this.record.fail(error)
      throw error
    }
  }

  /** Only what the person chose, or a graphics card that keeps failing, names a chip: OGAI-E picks the rest. */
  private async chipFor(): Promise<LoadSettings> {
    const chosen = getBackendPreference(this.options.id)
    const [first] = await nativeLadder(this.options.id)
    if (chosen === 'cpu' || first?.cpuOnly) return { device: 'cpu', gpu_layers: 0 }
    return chosen === 'auto' ? {} : { device: chosen, allow_fallbacks: true }
  }

  private onDeviceFault(): void {
    const now = Date.now()
    this.faults = this.faults.filter(({ at }) => now - at < WINDOW_MS)
    this.faults.push({ chip: this.chip, at: now })
    if (this.chip !== 'cpu' && this.faults.filter(({ chip }) => chip === this.chip).length >= 2)
      demoteBackend(this.options.id, this.chip as NativeStep['backend'])
  }

  private onStopped({ failure }: EngineStop): void {
    this.ready = false
    this.lastStop = failure?.reason ?? `The ${this.options.label} model stopped unexpectedly.`
    this.record?.fail(this.lastStop)
    if (this.wanted) this.bringBack(this.generation).catch(() => {})
  }

  /** Starts it again after it stopped by itself, a little later each time, until it has stopped too often. */
  private async bringBack(generation: number): Promise<void> {
    while (this.isWanted(generation) && !this.ready) {
      this.restarts = this.restarts.filter((at) => Date.now() - at < WINDOW_MS)
      if (this.restarts.length >= MOST_RESTARTS) {
        this.failureCode = 'startup'
        this.record = beginRuntimeBackend(this.options.id, this.options.label)
        this.record.fail(LIMIT_REASON)
        return
      }
      this.restarts.push(Date.now())
      await delay(1_000 * this.restarts.length)
      if (this.isWanted(generation)) await this.start().catch(() => {})
    }
  }
}
