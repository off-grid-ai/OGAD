import { GenerationFailure } from './generation-failure'
import { beginRuntimeBackend } from './runtime-backends'
// Persistent stable-diffusion.cpp server (the bundled `sd-server`).
//
// Unlike the one-shot `sd-cli` in imagegen.ts (which spawns, loads the whole
// model from disk, compiles Metal shaders, generates ONE image, and exits), this
// keeps ONE model resident across images. The payoff on Apple Silicon is large
// and measured: on an M4 the first image after launch pays a ~13s Metal
// shader-compile warmup + a ~5s model load, but every image after that skips
// BOTH — ~7s warm vs ~45s cold for the same 512² / 4-step generation.
//
// Memory contract (Apple Silicon unified memory): the chat LLM (gemma) and an
// image model can NOT both be resident or the machine swaps and freezes — the
// same constraint imagegen.ts guards with llm.pause()/resume(). A resident image
// server would hold ~4GB indefinitely and starve chat, so this service does NOT
// stay up forever: after `idleMs` with no generation it evicts itself (kills the
// process, freeing the memory) and fires an eviction hook so the caller can warm
// the LLM back up. A burst of images stays hot; chat returns after the burst.
//
// SOLID: the process lifecycle + HTTP client live here; the pure request/arg/
// result shaping is extracted into exported functions (unit-tested, zero-IO).
import { spawn, type ChildProcess, execSync } from 'child_process'
import path from 'path'
import fs from 'fs'
import { usableCpuCount } from './cpu-cores'
import { engineBuild, isPackaged } from './runtime-env'
import { killOrphansOnPort as reapOrphansOnPort } from './kill-orphan-port'
import { engineCanListen, pickFreePort } from './free-port'
import { findSdBinaries, sdRuntimeLibraryEnv } from './imagegen/sd-runtime'
import { getResidencyMode } from './runtime-residency'
import { filesMB } from './model-footprint'

/** An allowance for activations and buffers beside the weights while generating. */
export const SD_WORKING_MB = 1536

/** Off the LLM's 8439 so both engines can bind (they never run at once, but a
 *  lingering LLM shouldn't block the image server's port either). */
const SD_SERVER_PORT = 8440

/** Context (launch-time) knobs that pin a resident model. A change here means the
 *  server must be restarted to take effect. */
export interface SdServerContext {
  /** Full model path (`-m`). Full-pipeline checkpoints only (this path doesn't
   *  handle the Z-Image 3-file stack or UNET-only+companions — those stay
   *  one-shot in imagegen.ts). */
  modelPath: string
  diffusionModel?: boolean
  llmPath?: string
  llmVisionPath?: string
  vaePath?: string
  threads?: number
  /** Flash attention in the diffusion model — faster, lower memory. */
  diffusionFa?: boolean
  /** Direct convolutions. On a Mac a 1024x1024 picture takes 135 s instead of 245 s, same picture. */
  convDirect?: boolean
  /** Optional TAESD decoder path — swaps the slow full VAE decode for the tiny
   *  autoencoder (sub-second decode). A launch-time arg, so toggling it restarts
   *  the resident server (it's part of the context key). */
  taesdPath?: string
  port?: number
}

/** Per-image generation request (maps to POST /sdcpp/v1/img_gen). */
export interface SdGenRequest {
  prompt: string
  negativePrompt?: string
  width?: number
  height?: number
  steps?: number
  seed?: number
  /** Classifier-free guidance text scale. cfg 1.0 disables CFG (one forward pass
   *  per step) — the fast, few-step turbo/lightning config. */
  cfgScale?: number
  sampleMethod?: string
  /** Denoiser sigma schedule (e.g. 'karras'). Essential for crisp few-step output.
   *  Omit it to let the engine pick the model's own schedule (diffusion-transformer
   *  stacks); sd-server rejects any name outside its list with HTTP 400. */
  scheduler?: string
  /** Qwen editing uses reference images, not diffusion img2img strength. */
  refImages?: string[]
}

/** Build the sd-server launch argv (context/model args only; generation params
 *  are sent per-request over HTTP). Pure. */
export function buildSdServerContextArgs(ctx: SdServerContext): string[] {
  const args = [
    ctx.diffusionModel ? '--diffusion-model' : '-m',
    ctx.modelPath,
    '--listen-port',
    String(ctx.port ?? SD_SERVER_PORT)
  ]
  if (ctx.llmPath) args.push('--llm', ctx.llmPath)
  if (ctx.llmVisionPath) args.push('--llm_vision', ctx.llmVisionPath)
  if (ctx.vaePath) args.push('--vae', ctx.vaePath)
  if (ctx.diffusionFa) args.push('--diffusion-fa')
  if (ctx.convDirect) args.push('--diffusion-conv-direct', '--vae-conv-direct')
  if (ctx.taesdPath) args.push('--taesd', ctx.taesdPath)
  args.push('-t', String(ctx.threads ?? Math.max(1, usableCpuCount() - 2)))
  return args
}

/** A stable key identifying a resident configuration — the server is restarted
 *  when this changes (model swap, flag change). Pure. */
export function contextKey(ctx: SdServerContext): string {
  return JSON.stringify([
    ctx.modelPath,
    ctx.diffusionModel ?? false,
    ctx.llmPath ?? null,
    ctx.llmVisionPath ?? null,
    ctx.vaePath ?? null,
    ctx.diffusionFa ?? false,
    ctx.convDirect ?? false,
    ctx.taesdPath ?? null,
    ctx.threads ?? null,
    ctx.port ?? SD_SERVER_PORT
  ])
}

/** Build the JSON body for POST /sdcpp/v1/img_gen. The steps/method/guidance
 *  live in a NESTED `sample_params` object — a top-level `sample_steps` is
 *  silently ignored by sd-server (it falls back to its 20-step default). The
 *  scheduler is sent only when the caller names one, like the CLI's `--scheduler`. Pure. */
export function buildImgGenRequest(
  req: SdGenRequest,
  withPreview = false
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    prompt: req.prompt,
    negative_prompt: req.negativePrompt ?? '',
    width: req.width ?? 512,
    height: req.height ?? 512,
    sample_params: {
      sample_steps: req.steps ?? 8,
      sample_method: req.sampleMethod ?? 'dpm++2m',
      ...(req.scheduler ? { scheduler: req.scheduler } : {}),
      guidance: { txt_cfg: req.cfgScale ?? 2.0 }
    }
  }
  // A rough frame every step ('proj' needs no extra model), so the image forms on screen.
  // Only when a caller shows it; otherwise the server keeps its default of no previews.
  if (withPreview) {
    body.preview = 'proj'
    body.preview_interval = 1
  }
  if (req.refImages?.length) body.ref_images = req.refImages
  if (typeof req.seed === 'number' && req.seed >= 0) body.seed = req.seed
  return body
}

export interface JobOutcome {
  /** True once the job reached a terminal state (completed or failed). */
  done: boolean
  ok: boolean
  /** Base64 PNG (no data: prefix) when ok. */
  pngBase64?: string
  error?: string
  /** Progress in [0,1] while running, if the server reported it. */
  progress?: number
  /** The latest step preview while running: base64 PNG and its place in the sampling pass. */
  preview?: { pngBase64: string; step: number; total: number }
  /** The seed the server actually used, when it reports one (so a random -1
   *  request can still be reproduced). Undefined if the server doesn't surface it. */
  seed?: number
}

/** Interpret a /sdcpp/v1/jobs/<id> status body into a terminal/partial outcome.
 *  Pure — no IO, so it's unit-testable against captured server payloads. */
export function parseJobResult(job: unknown): JobOutcome {
  const j = (job ?? {}) as Record<string, unknown>
  const status = String(j.status ?? '')
  const terminalOk = status === 'completed' || status === 'succeeded'
  const terminalFail = status === 'failed' || status === 'error' || status === 'cancelled'
  const progress = typeof j.progress === 'number' ? j.progress : undefined
  const p = (j.preview ?? null) as Record<string, unknown> | null
  const preview =
    p &&
    typeof p.b64_json === 'string' &&
    typeof p.step === 'number' &&
    typeof p.total_steps === 'number'
      ? { pngBase64: p.b64_json, step: p.step, total: p.total_steps }
      : undefined
  if (terminalOk) {
    const result = (j.result ?? {}) as Record<string, unknown>
    const images = Array.isArray(result.images) ? result.images : []
    const first = (images.find((x) => x && typeof x === 'object') ?? {}) as Record<string, unknown>
    const b64 = typeof first.b64_json === 'string' ? first.b64_json : undefined
    if (!b64)
      return { done: true, ok: false, error: 'server reported success but returned no image' }
    // Surface the seed the server actually used (on the job, its result, or the
    // image entry) so a random (-1) request stays reproducible. Undefined if absent.
    const seedRaw = j.seed ?? result.seed ?? first.seed
    const seed = typeof seedRaw === 'number' ? seedRaw : undefined
    return { done: true, ok: true, pngBase64: b64, progress, seed }
  }
  if (terminalFail) {
    // Newer servers send { code, message }; older ones a string.
    const message =
      typeof j.error === 'string' ? j.error : (j.error as { message?: unknown } | null)?.message
    const err = typeof message === 'string' && message ? message : `job ${status}`
    return { done: true, ok: false, error: err }
  }
  return { done: false, ok: false, progress, ...(preview ? { preview } : {}) }
}

/** The engine reports a failed step with its source position ("line 47, column 21: prompt
 *  encoding failed"). A text encoder or diffusion step that produces nothing is, in practice, an
 *  allocation that failed because graphics memory is full (seen with two large chat engines
 *  resident). Say that, and what to do; keep the engine's words for anything else. Pure. */
export function describeSdJobFailure(error: string | undefined): string {
  return sdJobFailure(error).message
}

/** The engine's own job failure as a typed error: out of graphics memory, or the engine's message. */
export function sdJobFailure(error: string | undefined): GenerationFailure {
  const message = (error ?? '').replace(/^line \d+, column \d+:\s*/i, '').trim()
  if (
    /prompt encoding failed|diffusion output shape|out of (?:device )?memory|OutOfDeviceMemory|failed to allocate/i.test(
      message
    )
  ) {
    return new GenerationFailure(
      'out_of_memory',
      'The image engine ran out of graphics memory. Unload other models and try again.'
    )
  }
  return new GenerationFailure('engine_crashed', message || 'Image generation failed.')
}

/** Turn a REJECTED fetch to the resident sd-server into an ACTIONABLE message. A bare
 *  "fetch failed" (connection refused) means the server stopped accepting connections
 *  mid-job — it crashed, usually under memory pressure (image weights + the chat model on
 *  unified memory). Surface its recent stderr so the cause is visible instead of guessed —
 *  the same lesson as llama-error.ts (never let an engine die with an opaque error). Pure. */
export function describeSdFetchFailure(
  serverAlive: boolean,
  stderrTail: string[],
  raw: unknown
): string {
  const reason = serverAlive ? 'became unreachable' : 'crashed'
  const tail = stderrTail.slice(-6).join(' | ').trim()
  const rawMsg = raw instanceof Error ? raw.message : String(raw)
  return `sd-server ${reason} during image generation` + (tail ? `: ${tail}` : ` (${rawMsg})`)
}

interface SdGenProgress {
  step: number
  total: number
  /** data: URL of the latest step preview, once the server has sent one. */
  preview?: string
}

/** The progress to report for one poll: the server's step when it sent a preview, else its
 *  fractional progress over `total` steps, else nothing. Every event carries the latest frame
 *  (`previewUrl`), because a consumer replaces its progress with each event and a step without a
 *  new frame must not drop the picture from the screen. Pure. */
export function stepProgress(
  outcome: JobOutcome,
  total: number,
  previewUrl: string | undefined
): SdGenProgress | null {
  const frame = previewUrl ? { preview: previewUrl } : {}
  if (outcome.preview) {
    return { step: outcome.preview.step, total: outcome.preview.total, ...frame }
  }
  if (typeof outcome.progress === 'number') {
    return { step: Math.min(total, Math.round(outcome.progress * total)), total, ...frame }
  }
  return null
}

/** The resident image server. One instance (the exported `sdServer`). */
class SdServerService {
  private server: ChildProcess | null = null
  private port = SD_SERVER_PORT
  private activeKey: string | null = null // contextKey of the loaded model, null when down
  private activeContext: SdServerContext | null = null // what activeKey was built from
  private startPromise: Promise<void> | null = null
  private startEpoch = 0
  private activeBinary: string | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idleMs = 60_000 // keep the model hot for a minute of inactivity, then evict
  private evictionHook: (() => void) | null = null
  private stderrTail: string[] = []
  private currentJobId: string | null = null
  private backendState?: ReturnType<typeof beginRuntimeBackend>

  /** Called after the server self-evicts on idle (or is stopped), so the caller
   *  can warm the LLM back up now that the image model's memory is freed. */
  setEvictionHook(fn: () => void): void {
    this.evictionHook = fn
  }

  /** Tune the idle window (mainly for tests). */
  setIdleMs(ms: number): void {
    this.idleMs = ms
  }

  isUp(): boolean {
    return this.server !== null && this.activeKey !== null
  }

  /** Memory the loaded model holds, in MB: its weight files plus a working allowance for
   *  activations at the default size. 0 when the server is down. */
  residentMB(): number {
    const ctx = this.activeContext
    if (!this.isUp() || !ctx) return 0
    return (
      filesMB([ctx.modelPath, ctx.llmPath, ctx.llmVisionPath, ctx.vaePath, ctx.taesdPath]) +
      SD_WORKING_MB
    )
  }

  private base(): string {
    return `http://127.0.0.1:${this.port}`
  }

  /** fetch() to the resident server, but a REJECTION (server died mid-job) is re-thrown
   *  with the server's stderr tail so the failure is actionable, not an opaque "fetch
   *  failed" (the user-facing symptom we saw). A non-2xx response is left to the caller. */
  private async sdFetch(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init)
    } catch (e) {
      throw new GenerationFailure('engine_crashed', describeSdFetchFailure(this.server !== null, this.stderrTail, e))
    }
  }

  /** Binary that successfully loaded the resident image model. */
  getBinaryPath(): string | null {
    return this.activeBinary
  }

  /** Ensure a server is up with EXACTLY this context; restart on a model/flag
   *  swap. Cancels any pending idle-eviction (we're about to be busy). */
  async ensureUp(ctx: SdServerContext): Promise<void> {
    this.clearIdleTimer()
    const key = contextKey({ ...ctx, port: this.port })
    if (this.server && this.activeKey === key) return // already the right model
    if (this.server && this.activeKey !== key) this.stopProcess() // swap → restart
    if (this.startPromise !== null) return this.startPromise
    this.startPromise = this.startWithFallback(ctx, this.startEpoch).finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async startWithFallback(ctx: SdServerContext, epoch: number): Promise<void> {
    const binaries = await findSdBinaries('sd-server')
    if (!binaries.length) throw new GenerationFailure('engine_missing', 'No image engine is installed for this choice.')
    const failures: string[] = []
    for (const [index, step] of binaries.entries()) {
      if (epoch !== this.startEpoch) throw new GenerationFailure('cancelled', 'Image server startup canceled.')
      try {
        await this.spawn(
          ctx,
          step.path,
          step.cpuOnly && step.backend !== 'cpu',
          failures.length ? `Earlier engines did not start: ${failures.join('; ')}` : undefined
        )
        if (epoch !== this.startEpoch) throw new GenerationFailure('cancelled', 'Image server startup canceled.')
        return
      } catch (error) {
        this.stopProcess()
        failures.push(error instanceof Error ? error.message : String(error))
        if (epoch !== this.startEpoch || index === binaries.length - 1) throw error
        console.warn(`[sd-server] Runtime failed; retrying ${binaries[index + 1]?.path}`, error)
      }
    }
  }

  private async spawn(
    ctx: SdServerContext,
    bin: string,
    cpuOnly: boolean,
    fallbackReason?: string
  ): Promise<void> {
    if (!fs.existsSync(ctx.modelPath)) throw new GenerationFailure('model_missing', `Image model not found: ${ctx.modelPath}`)
    const binDir = path.dirname(bin)
    const epoch = this.startEpoch

    // Downloaded DMGs are quarantined; clear it on packaged builds (mirrors llm.ts).
    if (isPackaged() && process.platform === 'darwin') {
      try {
        execSync(`xattr -cr "${binDir}"`, { stdio: 'ignore' })
        execSync(`chmod +x "${bin}"`, { stdio: 'ignore' })
      } catch {
        /* best effort */
      }
    }

    // Kill an orphaned sd-server from a prior app process still holding the port,
    // but never a foreign process that merely happened to bind it.
    await this.killOrphanOnPort()
    // A port another app holds (another Off Grid AI, say) is not ours to free: take the next one.
    if (!(await engineCanListen(this.port))) {
      const free = await pickFreePort(this.port + 1, engineCanListen)
      if (free === null) throw new GenerationFailure('engine_start_failed', `No free port for the image engine near ${this.port}.`)
      this.port = free
    }
    // A Stop during the port work above cancels this start: no engine starts after it.
    if (epoch !== this.startEpoch) throw new GenerationFailure('cancelled', 'Image server startup canceled.')

    const args = buildSdServerContextArgs({ ...ctx, port: this.port })
    if (cpuOnly) args.push('--backend', 'cpu')
    // cwd at the binary dir so @executable_path rpath resolves libstable-diffusion.dylib.
    // Windows: prepend binDir to PATH so the co-located stable-diffusion DLLs resolve.
    const proc = spawn(bin, args, {
      cwd: binDir,
      env: {
        ...process.env,
        ...sdRuntimeLibraryEnv(process.platform, bin, process.env)
      }
    })
    const backendState = beginRuntimeBackend('image', ctx.modelPath)
    this.backendState = backendState
    this.server = proc
    this.stderrTail = []
    const capture = (d: Buffer): void => {
      backendState.observe(String(d))
      for (const line of String(d).split(/\r?\n/)) if (line.trim()) this.stderrTail.push(line)
      if (this.stderrTail.length > 50) this.stderrTail = this.stderrTail.slice(-50)
    }
    proc.stdout.on('data', capture)
    proc.stderr.on('data', capture)
    proc.on('error', (error) => {
      backendState.fail(error)
      if (this.server !== proc) return
      this.stderrTail.push(error.message)
      this.server = null
      this.activeKey = null
      this.activeBinary = null
    })
    proc.on('close', (code, signal) => {
      backendState.stop()
      if (this.server !== proc) return // an already-replaced instance
      this.stderrTail.push(signal ? `stopped by ${signal}` : `exit code ${code}`)
      this.server = null
      this.activeKey = null
      this.activeBinary = null
    })

    try {
      await this.waitForReady()
      backendState.ready(
        cpuOnly ? 'CPU' : undefined,
        undefined,
        fallbackReason,
        fallbackReason,
        engineBuild(bin)
      )
    } catch (error) {
      backendState.fail(error)
      throw error
    }
    // The port may have changed while starting: remember the model under the port it really has.
    this.activeKey = contextKey({ ...ctx, port: this.port })
    this.activeContext = ctx
    this.activeBinary = bin
  }

  private async waitForReady(timeoutMs = 90_000): Promise<void> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (!this.server)
        throw new GenerationFailure('engine_start_failed', `sd-server exited during startup: ${this.stderrTail.slice(-6).join(' | ')}`)
      try {
        const res = await fetch(`${this.base()}/sdcpp/v1/capabilities`)
        if (res.ok) return
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500))
    }
    throw new GenerationFailure('timeout', 'sd-server failed to become ready in time.')
  }

  /** Generate one image on the resident server. Assumes ensureUp() already ran
   *  with the intended model. Returns the raw PNG bytes + the seed used. */
  async generate(
    req: SdGenRequest,
    onProgress?: (p: SdGenProgress) => void
  ): Promise<{ png: Buffer; seed: number }> {
    this.backendState?.recordRequest()
    this.clearIdleTimer()
    const total = req.steps ?? 4
    try {
      const submit = await this.sdFetch(`${this.base()}/sdcpp/v1/img_gen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildImgGenRequest(req, Boolean(onProgress)))
      })
      if (!submit.ok) throw new GenerationFailure('rejected', `sd-server rejected the request (HTTP ${submit.status}).`)
      const job = (await submit.json()) as { id?: string; poll_url?: string }
      const pollUrl = job.poll_url ?? (job.id ? `/sdcpp/v1/jobs/${job.id}` : null)
      if (!pollUrl) throw new GenerationFailure('engine_unavailable', 'sd-server did not return a job to poll.')
      this.currentJobId = job.id ?? null
      // Every progress event carries the latest frame: a consumer replaces its progress with each
      // event, so a step without a new frame must not drop the picture from the screen.
      let lastPreview = ''
      let lastPreviewUrl: string | undefined

      for (;;) {
        await new Promise((r) => setTimeout(r, 150))
        const res = await this.sdFetch(`${this.base()}${pollUrl}`)
        if (!res.ok) throw new GenerationFailure('engine_unavailable', `job poll failed (HTTP ${res.status}).`)
        const status = await res.json()
        const outcome = parseJobResult(status)
        if (outcome.preview && outcome.preview.pngBase64 !== lastPreview) {
          lastPreview = outcome.preview.pngBase64
          lastPreviewUrl = `data:image/png;base64,${lastPreview}`
        }
        const progress = onProgress ? stepProgress(outcome, total, lastPreviewUrl) : null
        if (progress) onProgress?.(progress)
        if (!outcome.done) continue
        if (!outcome.ok) throw sdJobFailure(outcome.error)
        const png = Buffer.from(outcome.pngBase64!, 'base64')
        // Prefer the server-reported seed (for a reproducible -1 request); fall
        // back to the requested seed.
        return { png, seed: outcome.seed ?? req.seed ?? -1 }
      }
    } finally {
      this.currentJobId = null
      this.armIdleTimer()
    }
  }

  /** Cancel the in-flight job (if any) without tearing down the resident model. */
  async cancelCurrent(): Promise<boolean> {
    const id = this.currentJobId
    if (!id) return false
    try {
      await fetch(`${this.base()}/sdcpp/v1/jobs/${id}/cancel`, { method: 'POST' })
      return true
    } catch {
      return false
    }
  }

  /** Stop the server now (model swap, shutdown, or memory reclaim) and fire the
   *  eviction hook so the caller can warm the LLM back up. */
  stop(): void {
    this.startEpoch += 1
    this.clearIdleTimer()
    const wasUp = this.server !== null
    this.stopProcess()
    if (wasUp) this.evictionHook?.()
  }

  /** Stop the server without warming the LLM: an image job continues on the one-shot engine,
   *  which must not load the model beside a resident copy. Resolves once the process has exited
   *  and its memory is free. */
  stopForFallback(): Promise<void> {
    this.startEpoch += 1
    this.clearIdleTimer()
    const child = this.server
    const exited =
      !child || child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => child.once('exit', () => resolve()))
    this.stopProcess()
    return exited
  }

  /** Kill the process without firing the eviction hook (used on internal swaps
   *  where a new spawn follows immediately). */
  private stopProcess(): void {
    this.backendState?.stop()
    if (this.server) {
      try {
        this.server.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      this.server = null
    }
    this.activeKey = null
    this.activeBinary = null
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (getResidencyMode('image') === 'resident') return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.stop()
    }, this.idleMs)
    // Don't let the eviction timer keep the Node event loop (or a test) alive.
    ;(this.idleTimer as unknown as { unref?: () => void }).unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private async killOrphanOnPort(): Promise<void> {
    // Shared cross-platform reaper (kill-orphan-port.ts) — adds the Windows branch this
    // used to lack (a crashed sd-server would keep holding the port after a restart).
    // posix matches our OWN bundled binary by FULL PATH (a user's separately-run sd-server
    // is left untouched); win32's tasklist only exposes the image name, so match that.
    const ownBins = await findSdBinaries('sd-server')
    if (!ownBins.length) return
    reapOrphansOnPort(
      this.port,
      (info) =>
        process.platform === 'win32'
          ? /sd-server/i.test(info)
          : ownBins.some((bin) => info.includes(bin.path)),
      'sd-server'
    )
  }
}

export const sdServer = new SdServerService()
