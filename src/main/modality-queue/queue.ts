// ModalityQueue — the memory-admission scheduler for heavy model work.
//
// On a 16GB unified-memory Mac two big models resident at once (chat + image, or
// chat + replay-vision) overflow RAM and swap the whole machine into a beachball.
// This queue serializes heavy jobs by PRIORITY (see policy.ts) and, before a job runs, evicts
// only the engines the shared residency plan says must go for it to fit live memory. It
// generalizes the ad-hoc llm.pause()/resume() bracketing that imagegen.ts did
// inline: engines register themselves as evictable, jobs declare what they evict.
//
// SOLID: this file is the thin IO layer (async/await + eviction hooks + state);
// ALL ordering/admission decisions live in the pure policy.ts and are called from
// here. It never imports llm/image/capture — those register through the hooks.

import { AsyncLocalStorage } from 'async_hooks'
import { liveBudgetMB, planEviction, type Resident, type ResidentType } from '@offgrid/models'
import { DEFAULT_POLICY, selectNext, type PolicyConfig, type QueueJob, type Tier } from './policy'

/** An engine that can free its resident memory on demand; it loads again on its own next use. */
export interface Evictable {
  /** Free the engine's memory NOW. Awaited before a job that evicts it runs.
   *  MUST be idempotent/safe when the engine is already down (the queue always
   *  calls it for a declared id rather than tracking exact residency, so an engine
   *  that lazily reloaded can't slip through and leave two models resident). */
  evict: (by?: QueueRequest) => Promise<void> | void
  /** Clear the engine's eviction block WITHOUT loading a model. Called when the job that
   *  evicted it ends, and when a later engine fails to evict. The engine then loads on its
   *  own next use: nothing is reloaded only because memory came free. */
  recover?: () => Promise<void> | void
  /** What the engine holds in memory now, in MB (0 when nothing is loaded). With
   *  expectedMB and type, this lets the queue keep it resident while everything fits. */
  footprintMB?: () => number
  /** What the engine will hold once its current model is loaded, in MB. */
  expectedMB?: () => number
  /** The engine's kind, for the shared eviction priority (text kept longest). */
  type?: ResidentType
}

/** Live memory the system can still give, in MB. Injected (an IO boundary). */
export type MemoryProbe = () => { availableMB: number; totalMB: number }

/** A job to run through the queue. */
export interface QueueRequest {
  tier: Tier
  label: string
  /** The engine this job runs on, and optionally its expected size once loaded. With a memory
   *  probe set, the queue then frees only what the shared residency plan says, from `evicts`,
   *  instead of all of it. */
  uses?: { id: string; expectedMB?: number }
  /** Ids of registered evictables this job may free (if resident) before it runs. */
  evicts?: string[]
  /** A background job that foreground work may stop mid-run: its model request is aborted
   *  (`currentSignal`) and the job runs again from the start once the slot is free. Only for
   *  work that is safe to repeat, such as a single model call with no side effects. */
  preemptible?: boolean
  /** Told, while the job waits, how many jobs run or will run before it. */
  onWait?: (ahead: number) => void
  /** True once nobody waits for this job's result (its client left). If it still holds its slot
   *  `stallMs` after that while other jobs wait, the queue logs it and starts the next one. */
  abandoned?: () => boolean
}

// The two standard heavy jobs, defined once instead of spelled out at every
// call site (chat was inlined 4× in ipc.ts). A chat/tool turn evicts a resident
// image server; image generation evicts the resident LLM and the task engines (grounding,
// decision) — they can't co-reside on unified memory or on one GPU's VRAM. Frozen so a caller can't mutate the shared descriptor.
export const CHAT_JOB: QueueRequest = Object.freeze({
  tier: 2,
  label: 'chat',
  uses: { id: 'llm' },
  evicts: ['image']
})
export const IMAGE_JOB: QueueRequest = Object.freeze({
  tier: 2,
  label: 'image',
  uses: { id: 'image' },
  evicts: ['llm', 'grounding', 'decision']
})
export const VIDEO_JOB: QueueRequest = Object.freeze({
  tier: 2,
  label: 'video',
  // Like an image job, plus the image engine itself: a clip needs more memory than a picture.
  evicts: ['llm', 'image', 'grounding', 'decision']
})

// Background model work (capture distill, replay-vision, secretary/agent passes).
// Tier 3 = lowest priority: runs only when no chat/workspace/image job is running
// OR waiting. Preemptible: when speech or a chat turn arrives while one is running, its
// model request is aborted and it runs again later, so the person never waits behind it
// (measured 2026-10-15: a 67 s capture pass held a replayed voice reply to 39.8 s before its
// first sound; an aborted request frees llama-server within ~1.6 s). Evicts a resident image
// server (can't co-reside with the text/vision model it needs).
export const CAPTURE_JOB: QueueRequest = Object.freeze({
  tier: 3,
  label: 'capture',
  uses: { id: 'llm' },
  evicts: ['image'],
  preemptible: true
})

/** Reading a reply aloud. Tier 1 like dictation: it starts at once beside whatever runs, and no
 *  background pass starts while it runs or waits, so the voice is not competing for the GPU. */
export const SPEECH_JOB: QueueRequest = Object.freeze({ tier: 1, label: 'speech' })

/** How long background passes wait after foreground work ends: long enough for a voice reply's
 *  speech request to arrive (the renderer asks for it once the chat turn's last token lands).
 *  Measured 2026-10-15: without it, a capture pass queued behind the chat started the instant the
 *  turn ended, and the reply's speech then took 40-83 s instead of ~2.5 s. */
export const FOREGROUND_GRACE_MS = 3000

/** A tier-3 background job with a descriptive label (same tier + eviction policy as
 *  CAPTURE_JOB). Use for the many background LLM passes so they all share ONE
 *  priority + eviction policy instead of each spelling out an inline literal. */
export function backgroundJob(label: string): QueueRequest {
  return { tier: 3, label, uses: { id: 'llm' }, evicts: ['image'], preemptible: true }
}

/** How long a job whose caller left may keep its slot while others wait (see `abandoned`). */
export const STALL_MS = 30_000

/** Why a preempted job's model request was aborted. */
class PreemptedError extends Error {
  constructor(readonly by: string) {
    super(`Stopped to make room for ${by}; it runs again later.`)
    this.name = 'PreemptedError'
  }
}

/** Snapshot of what's running + waiting, for a "queued" indicator in the UI. */
export interface QueueState {
  running: { label: string; tier: Tier }[]
  queued: { label: string; tier: Tier }[]
}

interface Waiter {
  job: QueueJob
  request: QueueRequest
  admit: (entry: RunningEntry) => void
  reject: (reason: unknown) => void
}

interface RunningEntry {
  job: QueueJob
  /** The engine this job runs on: never evicted for another job while this one runs. */
  uses?: string
  /** Ids this job evicted, to release when it finishes. */
  evicted: string[]
  /** Stops a preemptible job's model request (see `currentSignal`). */
  controller?: AbortController
  /** Set when foreground work stopped this job: it runs again instead of failing. */
  preempted?: boolean
  startedAt: number
  /** The request this job runs for (see `abandoned`). */
  request: QueueRequest
  /** When the stall check first saw this job abandoned. */
  abandonedAt?: number
}

/** What a running job's async context carries: the signal that stops a preemptible one. */
interface JobContext {
  readonly signal?: AbortSignal
  /** The slot this job holds now; none while it waits for the person (see `whileWaiting`). */
  slot?: RunningEntry
}

export class ModalityQueue {
  private running = new Map<string, RunningEntry>()
  private waiting: Waiter[] = []
  private evictables = new Map<string, Evictable>()
  /** Engines whose model runs on another machine right now (see setRemoteEngine). */
  private remoteEngines = new Map<string, () => boolean>()
  /** When each engine last ran a job, for least-recently-used eviction. */
  private lastUsedAt = new Map<string, number>()
  private memoryProbe: MemoryProbe | null = null
  private seqCounter = 0
  private idCounter = 0
  private changeCbs = new Set<(s: QueueState) => void>()

  private cfg: PolicyConfig = { ...DEFAULT_POLICY }
  /** Background passes stay waiting until this time (see FOREGROUND_GRACE_MS). */
  private backgroundHeldUntil = 0
  /** Work the person is watching that makes many model calls with gaps between them (a Web Use
   *  task): while one holds the queue, background passes neither start nor keep running. */
  private foregroundHolds = new Map<number, string>()
  private holdCounter = 0
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private readonly foregroundGraceMs: number
  private readonly stallMs: number
  private stallTimer: ReturnType<typeof setInterval> | null = null

  /** `foregroundGraceMs`: how long tier 3 waits after a tier-1/2 job ends. 0 = no wait.
   *  `stallMs`: how long an abandoned job may hold its slot while others wait. */
  constructor(options: { foregroundGraceMs?: number; stallMs?: number } = {}) {
    this.foregroundGraceMs = options.foregroundGraceMs ?? 0
    this.stallMs = options.stallMs ?? STALL_MS
  }
  // Tracks whether the current async context is already executing inside a running
  // job, so a nested run() (sub-work of that job) runs INLINE instead of deadlocking.
  private readonly jobContext = new AsyncLocalStorage<JobContext>()
  /** Master switch. When off, run() executes fn immediately (today's concurrent
   *  behavior) — no serialization, no eviction. */
  private enabled = true

  /** Turn the queue on/off. Off = pre-queue concurrent behavior. */
  setEnabled(on: boolean): void {
    this.enabled = on
  }

  isEnabled(): boolean {
    return this.enabled
  }

  /** Whether a running tier-2 job lets a tier-1 (dictation) job run alongside it. */
  setTier1CoexistsWithTier2(coexists: boolean): void {
    this.cfg.tier1CoexistsWithTier2 = coexists
  }

  /** Register (or replace) an evictable engine by id. Engines register themselves
   *  so the queue never imports them (layering). The queue does NOT track exact
   *  residency — it always calls evict() for a declared id (evict is idempotent),
   *  so an engine that lazily reloaded can't leave two models resident. */
  registerEvictable(id: string, e: Evictable): void {
    this.evictables.set(id, e)
  }

  /** Tell the queue when an engine's model runs on another machine. Its jobs then hold no memory
   *  here, so they run at once and side by side: chats against a remote model server no longer
   *  wait for each other on this Mac. */
  setRemoteEngine(id: string, isRemote: (() => boolean) | null): void {
    if (isRemote) this.remoteEngines.set(id, isRemote)
    else this.remoteEngines.delete(id)
  }

  /** Set how live memory is read. Without it, a job frees everything it declares. */
  setMemoryProbe(probe: MemoryProbe | null): void {
    this.memoryProbe = probe
  }

  /**
   * Which loaded engines to free so this job's engine fits, from the shared residency policy (as
   * mobile plans it): residents stay loaded while they all fit live memory; when the job's engine
   * does not fit, idle engines go one at a time, lowest priority first (voice, transcription and
   * embedding sidecars before image, text last), then least recently used. Any idle engine may go,
   * not only the ones the job names: a job that could free only its named engine was admitted
   * without room when other idle engines held the memory. An engine a running job is using is
   * never freed. Without a probe, or a size for the incoming engine, it frees every declared id
   * (the safe behaviour for jobs that need all the memory, such as video).
   */
  private planEvictions(request: QueueRequest): string[] {
    const declared = request.evicts ?? []
    const uses = request.uses
    if (!uses || !this.memoryProbe) return declared
    const incomingMB = uses.expectedMB ?? this.evictables.get(uses.id)?.expectedMB?.()
    if (incomingMB === undefined || !Number.isFinite(incomingMB)) return declared
    const inUse = new Set(
      [...this.running.values()].flatMap((entry) => (entry.uses ? [entry.uses] : []))
    )
    const now = Date.now()
    const residents: Resident[] = []
    for (const [id, e] of this.evictables) {
      const sizeMB = e.footprintMB?.() ?? 0
      if (sizeMB <= 0) continue
      residents.push({
        key: id,
        type: e.type ?? 'classifier',
        sizeMB,
        pinned: inUse.has(id),
        lastUsedAt: this.lastUsedAt.get(id) ?? now
      })
    }
    const { availableMB, totalMB } = this.memoryProbe()
    const budgetMB = liveBudgetMB({
      residentMB: residents.reduce((sum, r) => sum + r.sizeMB, 0),
      availableMB,
      // Kept free for the OS and the person's other apps.
      headroomMB: Math.max(3072, totalMB * 0.1)
    })
    const type = this.evictables.get(uses.id)?.type ?? 'text'
    const plan = planEviction(residents, { key: uses.id, type, sizeMB: incomingMB }, budgetMB)
    return plan.evict.map((r) => r.key)
  }

  onChange(cb: (s: QueueState) => void): () => void {
    this.changeCbs.add(cb)
    return () => this.changeCbs.delete(cb)
  }

  getState(): QueueState {
    return {
      running: [...this.running.values()].map((e) => ({ label: e.job.label, tier: e.job.tier })),
      queued: this.waiting.map((w) => ({ label: w.job.label, tier: w.job.tier }))
    }
  }

  private emitChange(): void {
    const s = this.getState()
    for (const cb of this.changeCbs) {
      try {
        cb(s)
      } catch {
        /* a listener must never break the scheduler */
      }
    }
    for (const waiter of this.waiting) {
      if (!waiter.request.onWait) continue
      // Admission order (tier, then arrival), as the policy picks.
      const before = this.waiting.filter(
        (other) =>
          other.job.tier < waiter.job.tier ||
          (other.job.tier === waiter.job.tier && other.job.seq < waiter.job.seq)
      ).length
      try {
        waiter.request.onWait(this.running.size + before)
      } catch {
        /* a listener must never break the scheduler */
      }
    }
  }

  /**
   * Enqueue a job, wait until the policy admits it, evict what it declares, run
   * `fn`, release the slot, then admit the next waiter. Cooperative: a running
   * job is NEVER killed to make room — admission only gates jobs not yet started.
   */
  async run<T>(request: QueueRequest, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    if (!this.enabled) return fn()
    // A job on a remote engine uses no memory here: nothing to admit or evict.
    if (request.uses && this.remoteEngines.get(request.uses.id)?.()) return fn()

    // Reentrancy guard: a job started while ALREADY inside a running queued job is
    // sub-work of that job, which already holds a slot. Run it INLINE — re-admitting
    // would deadlock (a nested tier-3 task can never see running.length === 0 while
    // its tier-2 parent holds the slot). This is what makes it safe to wrap every
    // background LLM call in the queue without auditing the whole call graph.
    if (this.jobContext.getStore()) return fn()

    // A preempted job waits its turn again and runs from the start.
    for (;;) {
      const attempt = await this.attempt(request, fn, signal)
      if (attempt.done) return attempt.value
    }
  }

  /**
   * The signal that stops the current job's model request when foreground work preempts it.
   * Undefined outside a preemptible job. Model clients read it, so callers need not pass it.
   */
  currentSignal(): AbortSignal | undefined {
    return this.jobContext.getStore()?.signal
  }

  /**
   * Wait for the person inside a running job without holding up everyone else: the job gives its
   * slot back, so other chats answer meanwhile, and lines up for it again once `wait` ends. When
   * `signal` stops the job there is nothing left to run, so it does not line up again.
   */
  async whileWaiting<T>(wait: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const context = this.jobContext.getStore()
    const slot = context?.slot
    // A preemptible job is stopped through its slot's signal, so it keeps the slot.
    if (!context || !slot || slot.controller) return wait()
    context.slot = undefined
    await this.release(slot)
    return wait().finally(() => this.lineUpAgain(context, slot.request, signal))
  }

  private async lineUpAgain(
    context: JobContext,
    request: QueueRequest,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) return
    try {
      context.slot = await this.admit(request, signal)
    } catch (error) {
      if (!signal?.aborted) throw error
    }
  }

  /** One admission and run of `fn`. `done: false` when foreground work preempted it. */
  private async attempt<T>(
    request: QueueRequest,
    fn: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<{ done: true; value: T } | { done: false }> {
    const entry = await this.admit(request, signal)
    // Marks this async context as "inside a job", so any nested run() short-circuits.
    const context: JobContext = { signal: entry.controller?.signal, slot: entry }
    try {
      signal?.throwIfAborted()
      return { done: true, value: await this.jobContext.run(context, fn) }
    } catch (error) {
      if (!entry.preempted) throw error
      console.warn(
        `[ModalityQueue] preempted '${entry.job.label}' after ${Date.now() - entry.startedAt} ms; it runs again later`
      )
      return { done: false }
    } finally {
      if (context.slot) await this.release(context.slot)
    }
  }

  /** Wait until the policy gives this request a slot (at once if one is free right now). */
  private admit(request: QueueRequest, signal?: AbortSignal): Promise<RunningEntry> {
    const job: QueueJob = {
      id: `job-${String(++this.idCounter)}`,
      tier: request.tier,
      label: request.label,
      seq: ++this.seqCounter
    }
    return new Promise<RunningEntry>((resolve, reject) => {
      const abort = (): void => {
        const index = this.waiting.findIndex((waiter) => waiter.job.id === job.id)
        // An admitted job must finish eviction before it can release its slot.
        if (index === -1) return
        this.waiting.splice(index, 1)
        signal?.removeEventListener('abort', abort)
        reject(signal?.reason)
        this.emitChange()
        this.pump()
      }
      const admit = (entry: RunningEntry): void => {
        signal?.removeEventListener('abort', abort)
        resolve(entry)
      }
      const refuse = (reason: unknown): void => {
        signal?.removeEventListener('abort', abort)
        reject(reason)
      }
      this.waiting.push({ job, request, admit, reject: refuse })
      signal?.addEventListener('abort', abort, { once: true })
      this.emitChange()
      this.pump()
    })
  }

  /** Give a slot back and start whoever is next. */
  private async release(entry: RunningEntry): Promise<void> {
    // The stall check may have freed this slot already (and emptied `entry.evicted`).
    this.running.delete(entry.job.id)
    if (entry.job.tier !== 3) this.holdBackground()
    // Let what this job evicted load again on its own next use. Nothing reloads here: a model
    // nobody asks for next would only take back the memory the job just freed.
    for (const id of entry.evicted) {
      try {
        await this.evictables.get(id)?.recover?.()
      } catch (err) {
        console.error(`[ModalityQueue] release '${id}' failed:`, err)
      }
    }
    this.emitChange()
    this.pump()
  }

  /**
   * Keep background passes out until the returned release is called, and stop any running now.
   * For foreground work that calls the model many times with pauses between calls (a Web Use
   * task reads the page between steps): without it, a capture pass slipped into each pause and
   * the task's next call waited behind it (found live: a plan queued behind capture extract).
   */
  holdForeground(label: string): () => void {
    const id = ++this.holdCounter
    this.foregroundHolds.set(id, label)
    this.pump()
    return () => {
      if (!this.foregroundHolds.delete(id)) return
      this.holdBackground()
      this.pump()
    }
  }

  /** Foreground work (speech, a chat turn, a held task) is running or waiting: stop the
   *  preemptible background jobs that are running, so their model requests free the GPU now. */
  private preemptBackground(): void {
    const foreground =
      [...this.running.values()].find((e) => e.job.tier < 3)?.job.label ??
      this.waiting.find((w) => w.job.tier < 3)?.job.label ??
      this.foregroundHolds.values().next().value
    if (!foreground) return
    for (const entry of this.running.values()) {
      if (!entry.controller || entry.preempted) continue
      entry.preempted = true
      entry.controller.abort(new PreemptedError(foreground))
    }
  }

  /** Keep tier 3 waiting for the grace period, then look at the waiters again. */
  private holdBackground(): void {
    if (this.foregroundGraceMs <= 0) return
    this.backgroundHeldUntil = Date.now() + this.foregroundGraceMs
    if (this.graceTimer) clearTimeout(this.graceTimer)
    this.graceTimer = setTimeout(() => {
      // The latest hold owns this timer (an earlier one was cleared), so the hold ends here.
      this.graceTimer = null
      this.backgroundHeldUntil = 0
      this.pump()
    }, this.foregroundGraceMs)
    this.graceTimer.unref()
  }

  /** While jobs wait behind an abandoned job, check it now and then; see `releaseStalled`. */
  private watchStalls(): void {
    const watch =
      this.waiting.length > 0 && [...this.running.values()].some((e) => e.request.abandoned)
    if (!watch) {
      if (this.stallTimer) clearInterval(this.stallTimer)
      this.stallTimer = null
      return
    }
    if (this.stallTimer) return
    this.stallTimer = setInterval(
      () => this.releaseStalled(),
      Math.max(10, Math.min(5000, this.stallMs / 4))
    )
    this.stallTimer.unref()
  }

  /** Safety net: a job whose caller left that still holds its slot `stallMs` later while others
   *  wait has lost its way out (seen on 4.1.1: one left the queue wedged until a restart). Log it,
   *  free its slot and what it evicted, and start the next job. Its own end later changes nothing. */
  private releaseStalled(): void {
    const now = Date.now()
    for (const [id, entry] of this.running) {
      if (!entry.request.abandoned?.()) continue
      entry.abandonedAt ??= now
      if (this.waiting.length === 0 || now - entry.abandonedAt < this.stallMs) continue
      console.warn(
        `[ModalityQueue] '${entry.job.label}' held its slot ${now - entry.abandonedAt} ms after its caller left, with ${this.waiting.length} waiting; starting the next job`
      )
      this.running.delete(id)
      const evicted = entry.evicted
      entry.evicted = []
      for (const evictedId of evicted) {
        void Promise.resolve()
          .then(() => this.evictables.get(evictedId)?.recover?.())
          .catch((err) => console.error(`[ModalityQueue] release '${evictedId}' failed:`, err))
      }
    }
    this.emitChange()
    this.pump()
  }

  /** Move any admissible waiter into the running set (evicting first). Called
   *  whenever the running set changes. */
  private pump(): void {
    this.watchStalls()
    this.preemptBackground()
    // Admit greedily: tier-1 can coexist with a running tier-2, so more than one
    // waiter may become admissible on a single change.
    for (;;) {
      const runningArr = [...this.running.values()].map((e) => e.job)
      const waitingArr = this.waiting.map((w) => w.job)
      const backgroundHeld = this.foregroundHolds.size > 0 || Date.now() < this.backgroundHeldUntil
      const next = selectNext(runningArr, waitingArr, this.cfg, backgroundHeld)
      if (!next) return

      const idx = this.waiting.findIndex((w) => w.job.id === next.id)
      if (idx === -1) return // shouldn't happen — selectNext picks from waiting
      const waiter = this.waiting[idx]! // idx !== -1, so present
      this.waiting.splice(idx, 1)
      const entry: RunningEntry = {
        job: waiter.job,
        ...(waiter.request.uses ? { uses: waiter.request.uses.id } : {}),
        evicted: [],
        startedAt: Date.now(),
        request: waiter.request,
        ...(waiter.request.preemptible ? { controller: new AbortController() } : {})
      }
      this.running.set(waiter.job.id, entry)

      // Evict what this job declares, THEN admit. Eviction is async IO; we run it
      // in a microtask so pump() itself stays synchronous and the running-set
      // bookkeeping is consistent before any await.
      void this.admitAfterEvict(waiter, entry)
    }
  }

  private async admitAfterEvict(waiter: Waiter, entry: RunningEntry): Promise<void> {
    // Evict what the residency plan picks from the declared ids (all of them when the queue
    // cannot size the job). evict is idempotent when the engine is down. Record each for release.
    if (waiter.request.uses) this.lastUsedAt.set(waiter.request.uses.id, Date.now())
    for (const id of this.planEvictions(waiter.request)) {
      const e = this.evictables.get(id)
      if (!e) continue
      try {
        await e.evict(waiter.request)
        entry.evicted.push(id)
      } catch (err) {
        console.error(`[ModalityQueue] evict '${id}' failed:`, err)
        // An evictor can fail after it has set its pause block. Clear that block
        // and those of earlier evictions without loading any model into memory.
        for (const recoveryId of [id, ...[...entry.evicted].reverse()]) {
          try {
            await this.evictables.get(recoveryId)?.recover?.()
          } catch (recoverError) {
            console.error(`[ModalityQueue] recover '${recoveryId}' failed:`, recoverError)
          }
        }
        // Do not start a competing heavy model while eviction may be incomplete.
        this.running.delete(waiter.job.id)
        this.emitChange()
        waiter.reject(err)
        this.pump()
        return
      }
    }
    this.emitChange()
    waiter.admit(entry)
  }
}

/** The one process-wide queue. Engines register into it; callers wrap heavy work. */
export const modalityQueue = new ModalityQueue({ foregroundGraceMs: FOREGROUND_GRACE_MS })
