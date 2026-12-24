import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Mutex } from 'async-mutex'
import { pickFreePort } from '../free-port'
import { reapOrphanEngines } from '../kill-orphan-port'
import { engineSpawnEnv } from '../llm/spawn-env'
import { exe } from '../runtime-env'
import type { LemonadeHost } from './lemonade-host'

/** An installed model as the models manager describes it. */
export interface HostModel {
  id: string
  kind: string
  files: { name: string; path: string }[]
  /** The files under Lemonade's own names, when the app already knows which is which (video packs). */
  checkpoints?: Record<string, string>
  /** The app's own launch settings for this model, under Lemonade's names. */
  options?: Record<string, string | number>
}

/** The engine folder: lemond with its resources, our three engines, and the chip they were built for. */
export interface EngineFolder {
  dir: string
  backend: string
  /** Models that ship with the engines: search and voice in the form our core runs. */
  models: HostModel[]
}

const FIRST_PORT = 13_620
const READY_TRIES = 100
const READY_WAIT_MS = 200

/** `engine.json` names the chip ({"backend": "vulkan"}) and the models beside it; without it this build carries no engine folder. */
export function engineFolder(dir: string | null | undefined): EngineFolder | null {
  if (!dir) return null
  try {
    const { backend, models = [] } = JSON.parse(
      fs.readFileSync(path.join(dir, 'engine.json'), 'utf8')
    ) as {
      backend?: unknown
      models?: { id: string; kind: string; files: string[] }[]
    }
    if (typeof backend !== 'string') return null
    const own = models.map(({ id, kind, files }) => ({
      id,
      kind,
      files: files.map((name) => ({ name, path: path.join(dir, 'models', name) }))
    }))
    return { dir, backend, models: own }
  } catch {
    return null
  }
}

const isProjector = (name: string): boolean => /mmproj/i.test(name)

/** Lemonade's own model list, for the installed models whose files say all it needs to run them. */
export function lemonadeModels(models: readonly HostModel[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const add = (id: string, recipe: string, labels: string[], files: object): void => {
    out[id] = { ...files, labels: ['custom', ...labels], recipe, source: 'local_path' }
  }
  for (const { id, kind, files, checkpoints: named, options } of models) {
    if (kind === 'video' && named) {
      add(id, 'sd-cpp', ['video'], { checkpoints: named })
      continue
    }
    const projector = files.find((file) => isProjector(file.name))
    const weights = files.filter((file) => file !== projector)
    // Several weight files (a picture model in parts, a split GGUF) need roles this list does not carry.
    const main = weights.length === 1 ? weights[0]! : undefined
    if (!main) continue
    if ((kind === 'text' || kind === 'vision') && main.name.endsWith('.gguf')) {
      const own = options ? { recipe_options: options } : {}
      if (projector) {
        const checkpoints = { main: main.path, mmproj: projector.path }
        add(id, 'llamacpp', ['vision'], { checkpoints, ...own })
      } else add(id, 'llamacpp', [], { checkpoint: main.path, ...own })
    } else if (kind === 'embedding' && main.name.endsWith('.gguf')) {
      add(id, 'llamacpp', ['embeddings'], { checkpoint: main.path })
    } else if (kind === 'voice' && main.name.endsWith('.gguf') && projector) {
      const checkpoints = { main: main.path, mmproj: projector.path }
      add(id, 'llamacpp', ['tts'], { checkpoints })
    } else if (kind === 'transcription' && /^ggml-.*\.bin$/.test(path.basename(main.name))) {
      add(id, 'whispercpp', ['transcription'], { checkpoint: main.path })
    } else if (kind === 'image' && /\.(gguf|safetensors)$/.test(main.name)) {
      add(id, 'sd-cpp', ['image'], { checkpoint: main.path })
    }
  }
  return out
}

/** Launch flags Lemonade sets itself. */
const LEMONADE_SETS = new Set(['-m', '--mmproj', '--port', '--host', '-lv', '--metrics'])
/** Flags chosen for the app's selected chat model; they do not fit another one. */
const ONE_MODEL_ONLY = /^(--spec-|--image-min-tokens$|-ub$)/

/** The app's llama-server flags (see buildLaunchArgs) as Lemonade's options for one chat model. */
export function lemonadeChatOptions(
  argv: readonly string[],
  selected: boolean
): Record<string, string | number> {
  const options: Record<string, string | number> = {}
  const rest: string[] = []
  for (let at = 0; at < argv.length; at++) {
    const flag = argv[at]!
    const next = argv[at + 1]
    const value = next !== undefined && !/^-{1,2}[a-z]/i.test(next) ? next : undefined
    if (value !== undefined) at++
    if (LEMONADE_SETS.has(flag) || (!selected && ONE_MODEL_ONLY.test(flag))) continue
    if (flag === '-c') options.ctx_size = Number(value)
    else if (flag === '-np' || flag === '--parallel') {
      if (Number(value) > 1) options.parallel_requests = Number(value)
    } else if (/kv-?u/.test(flag)) continue
    else rest.push(flag, ...(value === undefined ? [] : [/\s/.test(value) ? `"${value}"` : value]))
  }
  return { ...options, llamacpp_args: rest.join(' ') }
}

function lemonadeConfig({ dir, backend }: EngineFolder, port: number): Record<string, unknown> {
  const engine = (name: string): Record<string, unknown> => {
    const bin = path.join(dir, 'engines', exe(`${name}-server`))
    return { backend, [`${backend}_bin`]: bin, cpu_bin: bin }
  }
  return {
    config_version: 2,
    host: '127.0.0.1',
    port,
    websocket_port: port + 1,
    broadcast: false,
    telemetry: false,
    offline: true,
    no_fetch_executables: true,
    auto_check_model_updates: false,
    auto_update_models: false,
    llamacpp: { ...engine('llama'), prefer_system: false },
    sdcpp: engine('sd'),
    whispercpp: engine('whisper')
  }
}

/** Lemonade as the app's own child: started on first use, locked with a key only the app holds. */
export class LemonadeProcess {
  private child: ChildProcess | null = null
  private host: LemonadeHost | null = null
  private models = ''
  /** It failed to start once: requests go on without it instead of each waiting for another try. */
  private broken = false
  private readonly starting = new Mutex()

  constructor(
    private readonly folder: () => EngineFolder | null,
    private readonly installed: () => Promise<HostModel[]>,
    /** Its settings, cache and log. */
    private readonly workDir: () => string
  ) {}

  /** The running host; undefined when this build has no engine folder or Lemonade will not start. */
  ensure(): Promise<LemonadeHost | undefined> {
    return this.starting.runExclusive(async () => {
      const folder = this.folder()
      if (!folder || this.broken) return undefined
      const models = JSON.stringify(
        lemonadeModels([...folder.models, ...(await this.installed())]),
        null,
        2
      )
      if (this.host && this.child?.exitCode === null) {
        // Lemonade reads its model list at start. A job in progress is never cut for a new model.
        if (models === this.models || (await this.busy())) return this.host
      }
      await this.stop()
      return this.start(folder, models)
    })
  }

  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    this.host = null
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const gone = new Promise((resolve) => child.once('exit', resolve))
    // lemond stops its engines on SIGTERM.
    child.kill('SIGTERM')
    await gone
  }

  private async start(folder: EngineFolder, models: string): Promise<LemonadeHost | undefined> {
    // A crashed app leaves lemond running, and lemond its engines: those are orphans only once it is gone.
    const ours = (command: string): boolean => command.startsWith(folder.dir + path.sep)
    if (reapOrphanEngines(ours) > 0) reapOrphanEngines(ours)
    const port = await pickFreePort(FIRST_PORT)
    if (port === null) return undefined
    const key = randomBytes(24).toString('hex')
    const work = this.workDir()
    const config = path.join(work, 'config')
    const cache = path.join(work, 'cache')
    fs.mkdirSync(config, { recursive: true })
    fs.mkdirSync(cache, { recursive: true })
    const settings = JSON.stringify(lemonadeConfig(folder, port), null, 2)
    fs.writeFileSync(path.join(config, 'config.json'), settings)
    fs.writeFileSync(path.join(config, 'user_models.json'), models)
    const log = fs.openSync(path.join(work, 'lemonade.log'), 'w')
    const child = spawn(
      path.join(folder.dir, exe('lemond')),
      ['--port', String(port), '--host', '127.0.0.1', '--no-broadcast', cache, config],
      {
        cwd: folder.dir,
        env: {
          ...process.env,
          ...engineSpawnEnv({
            platform: process.platform,
            binDir: path.join(folder.dir, 'engines'),
            currentEnv: process.env
          }),
          LEMONADE_API_KEY: key,
          LLAMA_API_KEY: key
        },
        stdio: ['ignore', log, log]
      }
    )
    fs.closeSync(log)
    const spawned = { failed: false }
    child.once('error', () => (spawned.failed = true))
    this.child = child
    const host = { url: `http://127.0.0.1:${port}`, key, ours: true }
    for (let i = 0; i < READY_TRIES && !spawned.failed && child.exitCode === null; i++) {
      if (await this.health(host)) {
        this.host = host
        this.models = models
        return host
      }
      await new Promise((resolve) => setTimeout(resolve, READY_WAIT_MS))
    }
    console.error(`[lemonade] did not start; see ${path.join(work, 'lemonade.log')}`)
    if (spawned.failed) this.child = null
    await this.stop()
    this.broken = true
    return undefined
  }

  private async health(
    host: LemonadeHost
  ): Promise<{ all_models_loaded?: { is_busy?: boolean }[] } | undefined> {
    try {
      const res = await fetch(`${host.url}/api/v1/health`, {
        headers: { authorization: `Bearer ${host.key}` }
      })
      return res.ok
        ? ((await res.json()) as { all_models_loaded?: { is_busy?: boolean }[] })
        : undefined
    } catch {
      return undefined
    }
  }

  private async busy(): Promise<boolean> {
    const health = this.host ? await this.health(this.host) : undefined
    return Boolean(health?.all_models_loaded?.some((model) => model.is_busy))
  }
}
