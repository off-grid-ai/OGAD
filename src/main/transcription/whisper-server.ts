import { beginRuntimeBackend } from '../runtime-backends'
// Resident whisper.cpp HTTP server (the bundled `whisper-server`).
//
// Unlike the one-shot whisper-cli in whisper-cli.ts (which spawns, RELOADS the
// whole ggml model from disk on EVERY call - ~3.3s - transcribes once, and exits),
// this keeps ONE model resident across requests: loaded once at launch, stays warm.
// Live/sliding-window dictation fires an interim transcription every few hundred ms;
// paying the model reload each tick makes it thrash and lag, so the resident server
// is the difference between true live text and a stutter.
//
// Mirrors sd-server.ts / llm.ts lifecycle: spawn on a fixed localhost port, wait
// for readiness over HTTP, restart on a model swap or crash, evict after an idle
// window (freeing the model's memory), and stop on host quit. Whisper models are
// small (a base model is ~150MB) so the idle window is generous - the memory
// pressure that forces the image server to evict aggressively doesn't apply here.
//
// SOLID: the process lifecycle + HTTP client live in WhisperServerService; the
// pure request/arg/parse shaping is extracted into exported functions (unit-tested,
// zero-IO), exactly as whisper-cli.ts extracts model resolution and parseSegments.
import { spawn, type ChildProcess, execSync } from 'child_process'
import path from 'path'
import fs from 'fs'
import { usableCpuCount } from '../cpu-cores'
import { engineBuild, isPackaged } from '../runtime-env'
import { findWhisperBinary, findWhisperBinaries, whisperRuntimeLibraryEnv } from './whisper-runtime'
import type { Transcript } from './types'
import { killOrphansOnPort as reapOrphansOnPort } from '../kill-orphan-port'
import { engineCanListen, pickFreePort } from '../free-port'
import { Mutex } from 'async-mutex'
import { filesMB } from '../model-footprint'

// Off the LLM (8439) and image (8440) ports so the resident STT engine can bind
// alongside them - they may all be warm at once (chat + dictation together).
const WHISPER_SERVER_PORT = 8441

/** Launch-time context that pins the resident model. A change here means the
 *  server must be restarted to take effect (part of the context key). */
export interface WhisperServerContext {
  /** Absolute path to the ggml whisper model (`-m`). */
  modelPath: string
  /** Inference threads (`-t`). Defaults to cpus-2, floored at 1. */
  threads?: number
  port?: number
}

/** Per-request inference params (maps to the /inference multipart form). */
export interface WhisperInferenceRequest {
  /** Absolute path to a 16 kHz mono WAV to transcribe. */
  wavPath: string
  /** Spoken-language hint; 'auto' detects. Default 'auto'. */
  language?: string
  /** Initial prompt biasing recognition toward custom vocabulary. */
  prompt?: string
  /** Aborts the request and response body. The shared server has no per-job native cancel API. */
  signal?: AbortSignal
}

/** Greedy decoding (one beam, one candidate), as MLX-Whisper decodes. whisper.cpp's default is 5 beams and best of 5:
 *  on 100 LibriSpeech test-clean clips with large-v3-turbo that took twice as long (RTF 0.065 vs 0.031 on an M-series
 *  Mac) for no better words (WER 1.66% vs 1.49%). 27 Dec 2026. */
export const WHISPER_GREEDY = ['-bs', '1', '-bo', '1'] as const

/** Build the whisper-server launch argv (context/model args only; per-request
 *  params are sent over HTTP). Pure. Mirrors buildSdServerContextArgs. */
export function buildWhisperServerArgs(ctx: WhisperServerContext): string[] {
  const args = [
    '-m',
    ctx.modelPath,
    '--host',
    '127.0.0.1',
    '--port',
    String(ctx.port ?? WHISPER_SERVER_PORT),
    '-t',
    String(ctx.threads ?? Math.max(1, usableCpuCount() - 2)),
    ...WHISPER_GREEDY
  ]
  return args
}

/** A stable key identifying a resident configuration - the server is restarted
 *  when this changes (model swap, thread change). Pure. */
export function whisperContextKey(ctx: WhisperServerContext): string {
  return JSON.stringify([ctx.modelPath, ctx.threads ?? null, ctx.port ?? WHISPER_SERVER_PORT])
}

/** The multipart form fields for POST /inference. whisper-server takes the audio
 *  as a `file` part plus text fields; we always ask for `json` so parsing is
 *  deterministic. The audio file itself is attached by the caller (it can't live
 *  in a pure builder). `language` is omitted when 'auto' so the server detects.
 *  Pure - returns the field map, not a wire body. */
export function buildInferenceFields(req: WhisperInferenceRequest): Record<string, string> {
  const fields: Record<string, string> = { response_format: 'json' }
  const lang = (req.language ?? 'auto').trim()
  if (lang && lang !== 'auto') fields.language = lang
  const prompt = (req.prompt ?? '').trim()
  if (prompt) fields.prompt = prompt.slice(0, 800)
  return fields
}

/** Parse whisper-server's /inference JSON response into a Transcript-shaped
 *  { text }. The server returns { "text": "..." } for response_format=json; some
 *  builds nest it or return an OpenAI-style { text }. A malformed/empty body
 *  yields empty text rather than throwing, so a bad interim tick degrades to
 *  "no text yet" instead of erroring the dictation loop. Pure. */
export function parseInferenceResponse(body: unknown): { text: string } {
  if (typeof body === 'string') {
    // Non-JSON (plain text) response: use it verbatim.
    return { text: body.trim() }
  }
  const b = (body ?? {}) as Record<string, unknown>
  // Direct { text } (the json/verbose_json shapes).
  if (typeof b.text === 'string') return { text: b.text.trim() }
  // Some builds return segments only; join their texts.
  if (Array.isArray(b.segments)) {
    const text = b.segments
      .map((s) =>
        s && typeof s === 'object' ? String((s as Record<string, unknown>).text ?? '') : ''
      )
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    return { text }
  }
  return { text: '' }
}

/** Which server holds each port, from before it starts until it stops. Team mode runs several side by side, and the
 *  orphan cleanup kills any engine of ours on a port, so a server must never go near a sibling's. */
const portHolders = new Map<number, WhisperServerService>()

/** The resident whisper server. One instance (the exported `whisperServer`). */
export class WhisperServerService {
  private server: ChildProcess | null = null
  private backendState?: ReturnType<typeof beginRuntimeBackend>
  private readonly inferenceMutex = new Mutex()
  private activeKey: string | null = null // whisperContextKey of the loaded model, null when down
  private activeModelPath: string | null = null
  private startPromise: Promise<void> | null = null
  private startEpoch = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idleMs = 5 * 60_000 // keep the model hot for 5 min of inactivity, then evict
  private stderrTail: string[] = []

  constructor(private port = WHISPER_SERVER_PORT) {}

  /** Tune the idle window (mainly for tests). */
  setIdleMs(ms: number): void {
    this.idleMs = ms
  }

  isUp(): boolean {
    return this.server !== null && this.activeKey !== null
  }

  private base(): string {
    return `http://127.0.0.1:${this.port}`
  }

  /** Resolve the bundled whisper-server binary across dev / packaged layouts. */
  findBinary(): Promise<string | null> {
    return findWhisperBinary('whisper-server')
  }

  /** Ensure a server is up with EXACTLY this context; restart on a model/thread
   *  swap. Cancels any pending idle-eviction (we're about to be busy). */
  async ensureUp(ctx: WhisperServerContext): Promise<void> {
    this.clearIdleTimer()
    const key = whisperContextKey({ ...ctx, port: this.port })
    if (this.server && this.activeKey === key) return // already the right model
    if (this.server && this.activeKey !== key) this.stopProcess() // swap -> restart
    if (this.startPromise !== null) return this.startPromise
    this.startPromise = this.startWithFallback(ctx).finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async startWithFallback(ctx: WhisperServerContext): Promise<void> {
    let epoch = this.startEpoch
    const steps = await findWhisperBinaries('whisper-server')
    const failures: string[] = []
    for (const [index, step] of steps.entries()) {
      if (epoch !== this.startEpoch) throw new Error('Transcription server startup canceled.')
      try {
        await this.spawn(
          ctx,
          step,
          epoch,
          failures.length ? `Earlier engines did not start: ${failures.join('; ')}` : undefined
        )
        return
      } catch (error) {
        if (epoch !== this.startEpoch) throw error
        failures.push(error instanceof Error ? error.message : String(error))
        this.stopProcess()
        epoch = this.startEpoch
        if (index === steps.length - 1) throw error
        console.warn(`[whisper-server] Runtime failed; retrying ${steps[index + 1]?.path}`, error)
      }
    }
  }

  /** Reserve `port` for this server when it can listen there and no sibling holds it. */
  private async holdPort(port: number): Promise<boolean> {
    const holder = portHolders.get(port)
    if (holder && holder !== this) return false
    portHolders.set(port, this)
    if (await engineCanListen(port)) return true
    if (portHolders.get(port) === this) portHolders.delete(port)
    return false
  }

  private releasePorts(): void {
    for (const [port, holder] of portHolders) if (holder === this) portHolders.delete(port)
  }

  private async spawn(
    ctx: WhisperServerContext,
    step: Awaited<ReturnType<typeof findWhisperBinaries>>[number],
    epoch: number,
    fallbackReason?: string
  ): Promise<void> {
    const bin = step.path
    if (!fs.existsSync(ctx.modelPath))
      throw new Error(`Transcription model not found: ${ctx.modelPath}`)
    const binDir = path.dirname(bin)

    // Downloaded DMGs are quarantined; clear it on packaged builds (mirrors llm.ts / sd-server.ts).
    if (isPackaged() && process.platform === 'darwin') {
      try {
        execSync(`xattr -cr "${binDir}"`, { stdio: 'ignore' })
        execSync(`chmod +x "${bin}"`, { stdio: 'ignore' })
      } catch {
        /* best effort */
      }
    }

    // Kill an orphaned whisper-server from a prior app process still holding the
    // port, but never a foreign process that merely happened to bind it.
    if (!portHolders.has(this.port)) {
      portHolders.set(this.port, this)
      await this.killOrphanOnPort()
    }
    // A port another app or a sibling holds is not ours to free: take the next one.
    if (!(await this.holdPort(this.port))) {
      const free = await pickFreePort(this.port + 1, (port) => this.holdPort(port))
      if (free === null) throw new Error(`No free port for speech-to-text near ${this.port}.`)
      this.port = free
    }
    if (epoch !== this.startEpoch) {
      this.releasePorts()
      throw new Error('Transcription server startup canceled.')
    }

    const args = buildWhisperServerArgs({ ...ctx, port: this.port })
    if (step.cpuOnly && step.backend !== 'cpu') args.push('-ng')
    // cwd at the binary dir so @rpath resolves the co-located libwhisper/libggml dylibs.
    const proc = spawn(bin, args, {
      cwd: binDir,
      // macOS: rpath for the co-located dylibs. Windows: prepend binDir to PATH so
      // the ggml/whisper DLLs next to the exe resolve.
      env: {
        ...process.env,
        ...whisperRuntimeLibraryEnv(process.platform, bin, process.env)
      }
    })
    const backendState = beginRuntimeBackend('transcription', ctx.modelPath)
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
    proc.on('close', () => {
      backendState.stop()
      if (this.server !== proc) return // an already-replaced instance
      this.releasePorts()
      this.server = null
      this.activeKey = null
    })

    try {
      await this.waitForReady()
      backendState.ready(
        step.cpuOnly ? 'CPU' : undefined,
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
    this.activeKey = whisperContextKey({ ...ctx, port: this.port })
    this.activeModelPath = ctx.modelPath
  }

  /** Memory the loaded model holds, in MB (weights plus a small decode allowance). 0 when down. */
  residentMB(): number {
    return this.isUp() && this.activeModelPath ? filesMB([this.activeModelPath]) + 200 : 0
  }

  private async waitForReady(timeoutMs = 60_000): Promise<void> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (!this.server) {
        throw new Error(
          `whisper-server exited during startup: ${this.stderrTail.slice(-6).join(' | ')}`
        )
      }
      try {
        // whisper-server serves an HTML page at / once the model is loaded and it's
        // listening. A 2xx means the socket is up and the model finished loading.
        const res = await fetch(`${this.base()}/`)
        if (res.ok) return
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    throw new Error('whisper-server failed to become ready in time.')
  }

  /** Run one request against the shared resident process. whisper-server has no
   *  per-job cancellation API, so this owner serializes native inference. Cancelling
   *  the active request can then stop its process without terminating another request;
   *  the next queued request restarts the resident process through ensureUp(). */
  async transcribe(ctx: WhisperServerContext, req: WhisperInferenceRequest): Promise<Transcript> {
    return this.inferenceMutex.runExclusive(async () => {
      req.signal?.throwIfAborted()
      const cancelNativeInference = (): void => this.stopProcess()
      req.signal?.addEventListener('abort', cancelNativeInference, { once: true })
      try {
        req.signal?.throwIfAborted()
        await this.ensureUp(ctx)
        req.signal?.throwIfAborted()
        this.backendState?.recordRequest()
        return await this.inference(req)
      } finally {
        req.signal?.removeEventListener('abort', cancelNativeInference)
      }
    })
  }

  /** Transcribe a 16 kHz mono WAV after the serialized owner loads its context. */
  private async inference(req: WhisperInferenceRequest): Promise<Transcript> {
    this.clearIdleTimer()
    try {
      const fields = buildInferenceFields(req)
      const form = new FormData()
      const bytes = await fs.promises.readFile(req.wavPath, { signal: req.signal })
      // FormData wants a Blob; the audio part is named `file` (whisper-server's field).
      form.append('file', new Blob([bytes], { type: 'audio/wav' }), path.basename(req.wavPath))
      for (const [k, v] of Object.entries(fields)) form.append(k, v)

      const res = await fetch(`${this.base()}/inference`, {
        method: 'POST',
        body: form,
        signal: req.signal
      })
      if (!res.ok) throw new Error(`whisper-server rejected the request (HTTP ${res.status}).`)
      // Prefer JSON; fall back to raw text so a plain-text build still parses.
      const ctype = res.headers.get('content-type') ?? ''
      const body: unknown = ctype.includes('application/json') ? await res.json() : await res.text()
      const { text } = parseInferenceResponse(body)
      const lang = req.language && req.language !== 'auto' ? req.language : undefined
      return { text, language: lang }
    } finally {
      this.armIdleTimer()
    }
  }

  /** Stop the server now (model swap, shutdown, or memory reclaim). */
  stop(): void {
    this.clearIdleTimer()
    this.stopProcess()
  }

  private stopProcess(): void {
    this.startEpoch++
    this.releasePorts()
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
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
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
    // used to lack (a crashed whisper-server would keep holding the port after a restart).
    // Match policy: posix matches our OWN bundled binary by FULL PATH (a user's separately
    // run whisper-server is left untouched); win32's tasklist only exposes the image name,
    // so match the exe name there.
    const ownBin = await this.findBinary()
    if (!ownBin) return
    reapOrphansOnPort(
      this.port,
      (info) =>
        process.platform === 'win32' ? /whisper-server/i.test(info) : info.includes(ownBin),
      'whisper-server'
    )
  }
}

/** Shared singleton - callers depend on this, not on the class. */
export const whisperServer = new WhisperServerService()
