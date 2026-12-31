// Model files this app has, held by OGAI-E for one kind of work: listed there by name once, kept in memory between
// uses for a while, and freed together. Transcription and voices each have one of these.
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Ogai, PullSource } from '@ogai/sdk'
import { ogai, ogaiRunning } from './ogai'

export type ModelFiles = { main: string } & Record<string, string>

/** How long an unused model stays in memory. */
const IDLE_MS = 5 * 60_000

export class OgaiModels {
  /** The models in memory, by the name OGAI-E lists them under, with their size. */
  readonly loaded = new Map<string, number>()
  /** Whether uses have run side by side since the models were last freed, so there may be a second copy of one. */
  shared = false
  /** The names each OGAI-E already knows. */
  private readonly listed = new WeakMap<Ogai, Set<string>>()
  private idle: NodeJS.Timeout | undefined
  private users = 0
  /** Models on their way out. The next use waits, or its own model would go with them. */
  private freeing: Promise<void> = Promise.resolve()

  constructor(private readonly onFreed?: () => void) {}

  /** The SDK, once nothing is being freed. */
  async client(): Promise<Ogai> {
    await this.freeing
    return ogai()
  }

  /** The name OGAI-E lists these files under. One for each file, so two folders with the same model stay apart. */
  async list(
    ai: Ogai,
    files: ModelFiles,
    source: Omit<PullSource, 'checkpoints'>
  ): Promise<string> {
    const place = createHash('sha256').update(Object.values(files).join('\n')).digest('hex')
    const name = `${path.basename(files.main, path.extname(files.main))}-${place.slice(0, 8)}`
    const known = this.listed.get(ai) ?? new Set()
    this.listed.set(ai, known)
    if (!known.has(name)) {
      await ai.pull(name, { ...source, checkpoints: files })
      known.add(name)
    }
    return name
  }

  /** Models stay while something uses them, and for a while after: `rest` says for how long. */
  async use<T>(work: () => Promise<T>, rest: () => 'free' | 'wait' | 'keep'): Promise<T> {
    this.users++
    if (this.users > 1) this.shared = true
    clearTimeout(this.idle)
    try {
      return await work()
    } finally {
      this.users--
      const then = this.users || !this.loaded.size ? 'keep' : rest()
      if (then === 'free') void this.free()
      if (then === 'wait') this.idle = setTimeout(() => void this.free(), IDLE_MS).unref()
    }
  }

  /** Frees the models. Nothing is started for it: with OGAI-E down there is nothing to free. */
  free(): Promise<void> {
    clearTimeout(this.idle)
    const names = [...this.loaded.keys()]
    this.loaded.clear()
    this.shared = this.users > 1
    this.onFreed?.()
    if (!names.length || !ogaiRunning()) return this.freeing
    const gone = ogai().then((ai) => Promise.all(names.map((name) => ai.unload(name))))
    this.freeing = Promise.allSettled([this.freeing, gone]).then(() => undefined)
    return this.freeing
  }

  get mb(): number {
    return [...this.loaded.values()].reduce((sum, mb) => sum + mb, 0)
  }
}
