// The Intel NPU compiles a model the first time llama.cpp's OpenVINO build loads it: 8 minutes for
// Llama 3.2 1B on a Lunar Lake laptop while it writes OpenVINO's compiled model cache, 4.6 s from the
// cache after. Here that compile runs as its own llama-server at low priority, with the chat server's
// graph settings: once /health answers, the model is compiled into the cache, the server stops, and a
// ready marker records it. Until then a request for the NPU runs on the GPU and says why (engine-run).
// One compile runs at a time, a request's compile goes before a prewarm, any compile can be cancelled,
// and a failed compile is kept and reported, never dropped.
import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { classifyLlamaError } from './llama-error'
import { dataDir } from './runtime-env'

export interface NpuCompileJob {
  modelPath: string
  /** The OpenVINO build's llama-server. */
  serverPath: string
  /** The chat launch arguments, listening on `port`. */
  args: string[]
  port: number
  /** The engine's spawn environment: the NPU and the compiled model cache folder. */
  env: Record<string, string>
}

export type NpuCompileState =
  | { state: 'ready' }
  | { state: 'compiling'; since: number }
  | { state: 'queued' }
  | { state: 'failed'; reason: string }
  | { state: 'cold' }

export type NpuCompilePriority = 'request' | 'prewarm'

/** The app's folder for OpenVINO's compiled models (GGML_OPENVINO_COMPILED_MODEL_CACHE_DIR). */
export function npuCacheDir(): string {
  return path.join(dataDir(), 'engine-cache', 'openvino')
}

/** The launch flags that shape the compiled graph; another value is another compile. */
const GRAPH_FLAGS = new Set([
  '-c',
  '--ctx-size',
  '-b',
  '--batch-size',
  '-ub',
  '--ubatch-size',
  '-fa',
  '--flash-attn',
  '-ctk',
  '--cache-type-k',
  '-ctv',
  '--cache-type-v',
  '-np',
  '--parallel'
])

/** One key per model file and graph settings. */
export function npuCompileKey(modelPath: string, args: readonly string[]): string {
  const stat = fs.statSync(modelPath)
  const graph: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (GRAPH_FLAGS.has(args[i]!)) graph.push(args[i]!, args[i + 1] ?? '')
  }
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([path.basename(modelPath), stat.size, Math.round(stat.mtimeMs), graph]))
    .digest('hex')
    .slice(0, 32)
}

/** What a request for the NPU is told while its model is not compiled yet. */
export function npuWaitReason(state: NpuCompileState): string | undefined {
  if (state.state === 'ready') return undefined
  if (state.state === 'failed') return `NPU compile failed: ${state.reason}`
  return 'compiling (first use, ~8 min)'
}

interface Running {
  key: string
  since: number
  proc: ChildProcess
  cancelled: boolean
}

export interface NpuCompilerOptions {
  /** The cache folder; markers live in its `ready` folder. */
  cacheDir: () => string
  /** How long a compile may take before it counts as failed. */
  timeoutMs?: number
  pollMs?: number
}

export class NpuCompiler {
  private queue: { key: string; job: NpuCompileJob; priority: NpuCompilePriority }[] = []
  private running: Running | null = null
  private failures = new Map<string, string>()
  private busy: { promise: Promise<void>; done: () => void } | null = null

  constructor(private readonly options: NpuCompilerOptions) {}

  private marker(key: string): string {
    return path.join(this.options.cacheDir(), 'ready', `${key}.json`)
  }

  state(key: string): NpuCompileState {
    if (fs.existsSync(this.marker(key))) return { state: 'ready' }
    if (this.running?.key === key) return { state: 'compiling', since: this.running.since }
    if (this.queue.some((item) => item.key === key)) return { state: 'queued' }
    const failure = this.failures.get(key)
    if (failure) return { state: 'failed', reason: failure }
    return { state: 'cold' }
  }

  /** Records a compiled graph: a compile finished, or the chat server itself loaded it on the NPU. */
  markReady(key: string, modelPath: string): void {
    const file = this.marker(key)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ model: path.basename(modelPath), at: new Date().toISOString() }))
    this.failures.delete(key)
  }

  /** Compile unless it is ready or on its way. A request's compile goes before prewarms; a failed one stays
   *  failed (and reported) until `retry` says a new download or a person asked again. */
  compile(
    key: string,
    job: NpuCompileJob,
    priority: NpuCompilePriority,
    retry = false
  ): NpuCompileState {
    const now = this.state(key)
    if (now.state === 'ready' || now.state === 'compiling') return now
    if (now.state === 'failed' && !retry) return now
    this.failures.delete(key)
    const queued = this.queue.findIndex((item) => item.key === key)
    if (queued >= 0) {
      if (priority === 'prewarm' || this.queue[queued]!.priority === 'request') return now
      this.queue.splice(queued, 1)
    }
    const item = { key, job, priority }
    if (priority === 'request') {
      const firstPrewarm = this.queue.findIndex((queuedItem) => queuedItem.priority === 'prewarm')
      this.queue.splice(firstPrewarm < 0 ? this.queue.length : firstPrewarm, 0, item)
    } else {
      this.queue.push(item)
    }
    this.pump()
    return this.state(key)
  }

  /** Stop one model's compile (queued or running), or every compile. Nothing is recorded as failed. */
  cancel(key?: string): void {
    this.queue = key ? this.queue.filter((item) => item.key !== key) : []
    const running = this.running
    if (running && (!key || running.key === key)) {
      running.cancelled = true
      running.proc.kill()
    }
  }

  /** Resolves once nothing is queued or compiling. */
  whenIdle(): Promise<void> {
    return this.busy?.promise ?? Promise.resolve()
  }

  private pump(): void {
    if (this.running) return
    const next = this.queue.shift()
    if (!next) {
      this.busy?.done()
      this.busy = null
      return
    }
    if (!this.busy) {
      let done: () => void = () => undefined
      const promise = new Promise<void>((resolve) => (done = resolve))
      this.busy = { promise, done }
    }
    void this.run(next.key, next.job).finally(() => {
      this.running = null
      this.pump()
    })
  }

  private async run(key: string, job: NpuCompileJob): Promise<void> {
    const cacheDir = job.env.GGML_OPENVINO_COMPILED_MODEL_CACHE_DIR ?? this.options.cacheDir()
    const unwritable = writable(cacheDir)
    if (unwritable) {
      this.fail(key, `cannot write the compiled model cache in ${cacheDir}: ${unwritable}`)
      return
    }
    const proc = spawn(job.serverPath, job.args, {
      env: { ...process.env, ...job.env },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    })
    const running: Running = { key, since: Date.now(), proc, cancelled: false }
    this.running = running
    try {
      if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // A priority the OS refuses leaves the compile at normal priority; it still runs.
    }
    const tail: string[] = []
    proc.stderr.on('data', (chunk: Buffer) => {
      tail.push(...chunk.toString().split(/\r?\n/).filter((line) => line.trim().length > 1))
      tail.splice(0, Math.max(0, tail.length - 30))
    })
    let exited: number | null | undefined
    proc.once('exit', (code) => (exited = code))
    proc.once('error', (error) => {
      tail.push(error.message)
      exited = -1
    })
    const deadline = Date.now() + (this.options.timeoutMs ?? 30 * 60_000)
    let healthy = false
    while (exited === undefined && Date.now() < deadline && !healthy) {
      await new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 1000))
      healthy = await health(job.port)
    }
    if (exited === undefined) {
      proc.kill()
      await new Promise((resolve) => (proc.exitCode !== null ? resolve(null) : proc.once('exit', resolve)))
    }
    if (running.cancelled) return
    if (!healthy) {
      const failure = classifyLlamaError(tail.join('\n'))?.reason
      this.fail(
        key,
        failure ??
          (exited === undefined
            ? 'the compile did not finish in time'
            : tail.at(-1) ?? `the engine stopped (exit ${String(exited)})`)
      )
      return
    }
    if (!hasFiles(cacheDir, path.join(cacheDir, 'ready'))) {
      this.fail(key, `OpenVINO wrote no compiled model to ${cacheDir}`)
      return
    }
    try {
      this.markReady(key, job.modelPath)
    } catch (error) {
      this.fail(key, `could not record the compiled model: ${(error as Error).message}`)
    }
  }

  private fail(key: string, reason: string): void {
    this.failures.set(key, reason)
    console.error(`[npu-compile] ${reason}`)
  }
}

function writable(dir: string): string | null {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, `.write-${process.pid}`)
    fs.writeFileSync(probe, '')
    fs.rmSync(probe)
    return null
  } catch (error) {
    return (error as Error).message
  }
}

/** Any file in the cache besides the ready markers. */
function hasFiles(dir: string, skip: string): boolean {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .some((entry) =>
        entry.isDirectory()
          ? path.join(dir, entry.name) !== skip && hasFiles(path.join(dir, entry.name), skip)
          : !entry.name.startsWith('.write-')
      )
  } catch {
    return false
  }
}

async function health(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`)
    await response.body?.cancel()
    return response.status === 200
  } catch {
    return false
  }
}

export const npuCompiler = new NpuCompiler({ cacheDir: npuCacheDir })
