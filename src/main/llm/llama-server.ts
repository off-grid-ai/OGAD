// One llama-server process: starts it, waits for its model, says what it loaded, answers, and stops it. Which model,
// which settings, and what to do when it stops belong to LLMService.
import { spawn, execSync, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import type { RuntimeBackend } from '../../shared/runtime-backends'
import { isPortFree, pickFreePort } from '../free-port'
import { GenerationFailure } from '../generation-failure'
import { reapOrphanProcessesOnPort, type PortReapResult } from '../kill-orphan-port'
import {
  classifyLlamaError,
  GPU_FAULT_PATTERN,
  modelPortConflictReason,
  windowsDllMissingExit
} from '../llama-error'
import { npuCacheDir } from '../npu-compile'
import { engineBuild, isPackaged } from '../runtime-env'
import { parseNativeBackend } from '../runtime-backends'
import { ENGINE_TEARDOWN_GRACE_MS, terminateEngine, type TeardownOutcome } from './engine-teardown'
import { offloadedLayerShare } from './gpu-device-probe'
import { postCompletionOnce } from './http-post'
import { engineSpawnEnv } from './spawn-env'
import { modelStartupQuietLimit, startupStalled } from './startup-timeout'
import { streamCompletion, type StreamOptions, type StreamResult } from './stream'
import { detectThinkingDialect, type ThinkingDialect } from './thinking-dialect'

export type EngineFailure = NonNullable<ReturnType<typeof classifyLlamaError>>

/** What a loaded engine says about itself and its model. */
export interface LoadedFacts {
  build: ReturnType<typeof engineBuild>
  placement: Pick<RuntimeBackend, 'backend' | 'device'> | undefined
  gpuOffload: ReturnType<typeof offloadedLayerShare>
  layers: { gpu: number; total: number } | undefined
  /** Which thinking controls the model understands, from the chat template it publishes. */
  thinkingDialect: ThinkingDialect
  mediaMarker: string | null
  /** Team mode through OGAI-E: the chats it runs at once, the most the memory holds, and the tokens they share. */
  chats?: { atOnce: number; most: number; sharedTokens: number }
}

/** The process ended without being told to by this class. */
export interface EngineStop {
  code: number | null
  signal: NodeJS.Signals | null
  /** It never got its model loaded: a failed launch, not a crash. */
  loading: boolean
  failure: EngineFailure | null
}

export interface EngineEvents {
  stopped: (stop: EngineStop) => void
  /** The GPU stopped responding while the model was loaded. */
  deviceFault: () => void
  /** Whether it is up changed, or may have. */
  changed: () => void
}

/** The safe reading of a server that will not answer /props. */
const UNKNOWN_PROPERTIES = { thinkingDialect: 'enable-thinking', mediaMarker: null } as const

/** Resolve true if `proc` exits within `timeoutMs`, false on timeout. */
function exitsWithin(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      proc.off('close', onExit)
      resolve(false)
    }, timeoutMs)
    proc.once('close', onExit)
  })
}

/** Take off the mark macOS puts on a downloaded app's files, which stops the engine from starting. */
function clearQuarantine(serverPath: string): void {
  if (!isPackaged() || process.platform !== 'darwin') return
  try {
    execSync(`xattr -cr "${path.dirname(serverPath)}"`, { stdio: 'ignore' })
    execSync(`chmod +x "${serverPath}"`, { stdio: 'ignore' })
    console.log('[LLMService] Cleared quarantine attributes from bin directory')
  } catch (e) {
    console.warn('[LLMService] Could not clear quarantine attributes:', e)
  }
}

export class LlamaServer {
  private proc: ChildProcess | null = null
  /** What it printed while loading. Never read after that: verbosity 4 also prints prompts. */
  private output = ''
  /** The last ~50 of those lines, which say why a load failed. */
  private tail: string[] = []
  /** When it last wrote anything; a load is given up on only after silence. */
  private lastOutputAt = 0

  constructor(
    /** Where it listens. Moves to a free port when another app holds this one. */
    public port: number,
    private readonly events: EngineEvents
  ) {}

  get pid(): number | undefined {
    return this.proc?.pid
  }

  /** The process is there: loading its model, or loaded. */
  isRunning(): boolean {
    return this.proc !== null
  }

  /** Why the last load failed, when the engine's own words say it. */
  loadFailure(): EngineFailure | null {
    return classifyLlamaError(this.tail.join('\n'))
  }

  /** Starts one llama-server program and waits until its model is loaded. Null when it can't, with the process gone,
   *  so the caller can try the next engine. */
  async start(serverPath: string, args: string[]): Promise<LoadedFacts | null> {
    const binDir = path.dirname(serverPath)
    console.log(`[LLMService] Starting llama-server from ${serverPath}`)
    clearQuarantine(serverPath)
    this.output = ''
    this.tail = []
    this.lastOutputAt = Date.now()
    let proc: ChildProcess
    try {
      proc = spawn(serverPath, args, {
        env: {
          ...process.env,
          ...engineSpawnEnv({
            platform: process.platform,
            binDir,
            currentEnv: process.env,
            compiledCacheDir: npuCacheDir()
          })
        }
      })
    } catch (e) {
      console.error(`[LLMService] failed to spawn ${serverPath}:`, e)
      return null
    }
    this.proc = proc
    this.events.changed()
    const state = { loading: true, abandoned: false }
    this.watch(proc, state)
    try {
      // No total deadline: a large model loads for as long as llama-server keeps
      // printing progress. Only a crash or a silent, stuck server moves to the next engine.
      const properties = await this.waitForModel(modelStartupQuietLimit(path.basename(binDir)))
      if (this.proc !== proc) throw new GenerationFailure('cancelled', 'Model load was cancelled')
      // From here a close is a crash.
      state.loading = false
      this.tail = []
      return { ...this.placement(), ...properties, build: engineBuild(serverPath) }
    } catch (e) {
      console.error(`[LLMService] engine at ${binDir} failed to start:`, e)
      state.abandoned = true
      try {
        proc.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      if (this.proc === proc) this.proc = null
      this.events.changed()
      return null
    }
  }

  private watch(proc: ChildProcess, state: { loading: boolean; abandoned: boolean }): void {
    // A missing program or library surfaces here; the wait for the model then fails.
    proc.on('error', (e) => {
      console.error(`[LLMService] llama-server process error:`, e)
    })
    proc.stdout?.on('data', () => {
      this.lastOutputAt = Date.now()
    })
    proc.stderr?.on('data', (data) => {
      this.lastOutputAt = Date.now()
      const text = String(data)
      if (this.proc !== proc) return
      // Verbosity 4 also emits request traces. Read and log it only during model
      // load so user prompts cannot enter the app log or its diagnostic tail.
      if (!state.loading) {
        if (GPU_FAULT_PATTERN.test(text)) this.events.deviceFault()
        return
      }
      console.log(`[llama-server] ${text}`)
      this.output = (this.output + text).slice(-65536)
      this.tail = [...this.tail, ...text.split(/\r?\n/).filter((line) => line.trim())].slice(-50)
    })
    proc.on('close', (code, signal) => {
      console.log(`[llama-server] exited with code ${code} signal ${signal}`)
      // Replaced, stopped by us, or given up on during its launch.
      if (this.proc !== proc || state.abandoned) return
      // A missing DLL ends the process before it can print anything; name it for the classifier.
      if (windowsDllMissingExit(code)) this.tail.push('STATUS_DLL_NOT_FOUND (0xC0000135)')
      this.proc = null
      this.events.stopped({ code, signal, loading: state.loading, failure: this.loadFailure() })
    })
  }

  private placement(): Pick<LoadedFacts, 'placement' | 'gpuOffload' | 'layers'> {
    const layers = [...this.output.matchAll(/\boffloaded\s+(\d+)\/(\d+)\s+layers to GPU\b/gi)].at(
      -1
    )
    return {
      placement: parseNativeBackend(this.output),
      gpuOffload: offloadedLayerShare(this.output),
      layers: layers ? { gpu: Number(layers[1]), total: Number(layers[2]) } : undefined
    }
  }

  // Ready = the model is actually LOADED, not merely that the server answers.
  // /health can report OK before the weights finish loading, and an orphan server
  // on this port would answer /health while serving NO model, so /v1/models must list one too.
  private async waitForModel(
    quietLimit: number
  ): Promise<Pick<LoadedFacts, 'thinkingDialect' | 'mediaMarker'>> {
    let healthOk = false
    while (!startupStalled(Date.now(), this.lastOutputAt, quietLimit)) {
      if (!this.proc)
        throw new GenerationFailure(
          'engine_start_failed',
          'llama-server exited during startup — model failed to load'
        )
      try {
        if (!healthOk) healthOk = (await fetch(this.url('/health'))).ok
        if (healthOk) {
          const res = await fetch(this.url('/v1/models'))
          const body = res.ok ? await res.json().catch(() => null) : null
          if (Array.isArray(body?.data) && body.data.length > 0) return await this.properties()
        }
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500)) // NOSONAR: wait between sequential startup probes.
    }
    throw new GenerationFailure(
      'engine_crashed',
      'Server stopped responding while loading the model'
    )
  }

  /** The loaded model's request dialects. A server that will not answer /props gets the safe default. */
  private async properties(): Promise<Pick<LoadedFacts, 'thinkingDialect' | 'mediaMarker'>> {
    try {
      const res = await fetch(this.url('/props'))
      if (!res.ok) return UNKNOWN_PROPERTIES
      const body = (await res.json()) as { chat_template?: string; media_marker?: unknown }
      const thinkingDialect = detectThinkingDialect(body.chat_template)
      console.log(`[LLMService] thinking dialect: ${thinkingDialect}`)
      const marker = body.media_marker
      return {
        thinkingDialect,
        mediaMarker: typeof marker === 'string' && marker.length > 0 ? marker : null
      }
    } catch (e) {
      console.warn('[LLMService] could not read /props:', e)
      return UNKNOWN_PROPERTIES
    }
  }

  private url(route: string): string {
    return `http://127.0.0.1:${this.port}${route}`
  }

  /** One whole answer. A fresh connection each time (see http-post.ts). */
  post(
    body: string,
    timeoutMs?: number,
    signal?: AbortSignal,
    route?: '/completion'
  ): Promise<string> {
    return postCompletionOnce(this.port, body, timeoutMs, signal, route)
  }

  stream(
    body: string,
    onDelta: (text: string, kind: 'content' | 'reasoning') => void,
    options: StreamOptions
  ): Promise<StreamResult> {
    return streamCompletion(this.port, body, onDelta, options)
  }

  /** The process is alive and answers. */
  async healthy(): Promise<boolean> {
    const proc = this.proc
    if (!proc || proc.killed || proc.exitCode !== null || proc.signalCode !== null) return false
    try {
      const response = await fetch(this.url('/health'), { signal: AbortSignal.timeout(3000) })
      await response.body?.cancel()
      // The process may have been replaced while the request was in flight.
      return response.status === 200 && this.isCurrent(proc)
    } catch {
      return false
    }
  }

  private isCurrent(proc: ChildProcess): boolean {
    return this.proc === proc
  }

  /** Tells it to stop, without waiting. False when there was none. */
  kill(signal?: 'SIGKILL'): boolean {
    const proc = this.proc
    if (!proc) return false
    this.proc = null
    try {
      proc.kill(signal)
    } catch {
      /* already gone */
    }
    return true
  }

  /** Stops it and waits until it is gone, by force when it hangs. */
  async terminate(): Promise<TeardownOutcome> {
    const proc = this.proc
    if (!proc) return 'already-dead'
    const outcome = await terminateEngine(
      {
        isAlive: () => proc.exitCode === null && proc.signalCode === null,
        sendSignal: (sig) => {
          try {
            proc.kill(sig)
          } catch {
            /* already gone */
          }
        },
        waitForExit: (ms) => exitsWithin(proc, ms)
      },
      ENGINE_TEARDOWN_GRACE_MS
    )
    if (this.isCurrent(proc)) this.proc = null
    return outcome
  }

  /** Stops a llama-server of ours that a crashed app left on the port. Another live app's is left alone, and an
   *  unrelated program is never touched. */
  reapOrphans(): PortReapResult {
    return reapOrphanProcessesOnPort(this.port, (c) => /llama-server/i.test(c), 'llama-server')
  }

  /** Frees the port from our own orphan, or moves to the next free one when something else holds it. */
  async preparePort(): Promise<void> {
    // Let the OS release our reaped orphan's socket before we probe it.
    if (this.reapOrphans().killed > 0) await new Promise((resolve) => setTimeout(resolve, 400))
    if (await isPortFree(this.port)) return
    const free = await pickFreePort(this.port, (p) => isPortFree(p))
    if (free === null) {
      const reason = modelPortConflictReason(this.port)
      console.error(`[LLMService] ${reason}`)
      throw new GenerationFailure('engine_start_failed', reason)
    }
    console.warn(
      `[LLMService] port ${this.port} is held by another process — falling back to free port ${free}`
    )
    this.port = free
  }
}
