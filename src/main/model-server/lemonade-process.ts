import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Mutex } from 'async-mutex'
import { engineCanListen, pickFreePort } from '../free-port'
import { reapOrphanEngines } from '../kill-orphan-port'
import { gpuDeviceAvailable } from '../llm/gpu-device-probe'
import { engineSpawnEnv } from '../llm/spawn-env'
import { exe } from '../runtime-env'
import { ffmpegBin } from '../transcription/bin-resolution'
import { lemonadeRecipeLeads } from '@offgrid/models'
import type { MlxEngineStatus } from '../../shared/engine-updates'
import type { LemonadeHost } from './lemonade-host'
import { installMlx } from './mlx-install'

/** An installed model as the models manager describes it. */
export interface HostModel {
  id: string
  kind: string
  files: { name: string; path: string }[]
  /** The files under Lemonade's own names, when the app already knows which is which (video packs). */
  checkpoints?: Record<string, string>
  /** The app's own launch settings for this model, under Lemonade's names. */
  options?: Record<string, string | number>
  /** The one engine that runs this kind of file, for a model our core has no form of. */
  recipe?: ExtraEngine
}

/** The engine folder: lemond with its resources, our three engines, and the chip they were built for. */
export interface EngineFolder {
  dir: string
  backend: string
  /** Models that ship with the engines: search and voice in the form our core runs. */
  models: HostModel[]
  /** The only engines this folder serves (a Mac's folder: ["mlx"]). The app's own llama.cpp, image and
   *  speech engines keep everything else. Absent: the folder serves every model it can. */
  only?: string[]
}

const FIRST_PORT = 13_620
const READY_TRIES = 100
const READY_WAIT_MS = 200
const RETRY_MS = 5 * 60_000
/** Listing the installed models takes tens of milliseconds: a new one is noticed within this time. */
const MODELS_FRESH_MS = 10_000

/** `engine.json` names the chip ({"backend": "vulkan"}) and the models beside it; without it this build carries no engine folder.
 *  A folder for some engines only names them and its chip apart ({"serves": ["mlx"], "chip": "metal"}), with no
 *  `backend`: an app from before that reads no folder there, rather than one that runs everything. */
export function engineFolder(dir: string | null | undefined): EngineFolder | null {
  if (!dir) return null
  try {
    const {
      backend: every,
      chip,
      serves,
      models = []
    } = JSON.parse(fs.readFileSync(path.join(dir, 'engine.json'), 'utf8')) as {
      backend?: unknown
      models?: { id: string; kind: string; files: string[] }[]
      chip?: unknown
      serves?: unknown
    }
    const only = Array.isArray(serves)
      ? serves.filter((recipe): recipe is string => typeof recipe === 'string')
      : undefined
    const backend = only ? chip : every
    if (typeof backend !== 'string' || only?.length === 0) return null
    const own = models.map(({ id, kind, files }) => ({
      id,
      kind,
      files: files.map((name) => ({ name, path: path.join(dir, 'models', name) }))
    }))
    return { dir, backend, models: own, ...(only ? { only } : {}) }
  } catch {
    return null
  }
}

/** As the app's own Whisper runs: the best of five readings, no loops from earlier words, no invented
 *  sounds; and any audio format when ffmpeg is there (with --convert and no ffmpeg it quits at start). */
const whisperArgs = (): string => `-bs 5 -bo 5 -mc 0 -sns${ffmpegBin() ? ' --convert' : ''}`

/** PATH with the app's own ffmpeg first: Whisper runs it by name. */
function pathWithFfmpeg(current = ''): string {
  const ffmpeg = ffmpegBin()
  return [...(ffmpeg ? [path.dirname(ffmpeg)] : []), current].join(path.delimiter)
}

const isProjector = (name: string): boolean => /mmproj/i.test(name)

/** Engines an engine folder may carry beside the core ones: they run models the core has no form of. */
export const EXTRA_ENGINES = {
  onnxruntime: 'ort-server',
  executorch: 'executorch-speech',
  anemll: 'anemll-server',
  litert: 'litert-server'
} as const
/** The chips each of them can be started on; the others run on the CPU alone. */
const EXTRA_BACKENDS: Partial<Record<string, readonly string[]>> = {
  anemll: ['ane'],
  litert: ['gpu', 'cpu']
}
/** MLX is no program in the folder: the API installs it as its own Python environment, on Apple chips only. */
type ExtraEngine = keyof typeof EXTRA_ENGINES | 'mlx'
/** The first macOS each of these starts on, as its Darwin number (macOS 14 is 23, 15 is 24). macOS refuses
 *  to start a program built for a newer one, so on an older Mac the engine is not offered. */
const FIRST_DARWIN: Partial<Record<ExtraEngine, number>> = {
  onnxruntime: 23,
  mlx: 24,
  executorch: 24,
  anemll: 24
}
export const startsOnThisSystem = (
  recipe: string,
  platform: string = process.platform,
  release: string = os.release()
): boolean =>
  platform !== 'darwin' ||
  Number.parseInt(release, 10) >= (FIRST_DARWIN[recipe as ExtraEngine] ?? 0)
const mlxRunsHere = (): boolean =>
  process.platform === 'darwin' && process.arch === 'arm64' && startsOnThisSystem('mlx')

/** Whether this folder is a model saved by MLX. Other software's SafeTensors look alike by name, so its own
 *  mark inside the first weights file decides. */
function isMlxModel(dir: string): boolean {
  let file: number | undefined
  try {
    const weights = fs.readdirSync(dir).filter((name) => name.endsWith('.safetensors'))
    if (!weights.length || !fs.existsSync(path.join(dir, 'config.json'))) return false
    file = fs.openSync(path.join(dir, weights.sort()[0]!), 'r')
    // SafeTensors: eight bytes of length, then that much JSON.
    const length = Buffer.alloc(8)
    fs.readSync(file, length, 0, 8, 0)
    const size = Number(length.readBigUInt64LE())
    if (size > 100_000_000) return false
    const header = Buffer.alloc(size)
    fs.readSync(file, header, 0, size, 8)
    const { __metadata__: about } = JSON.parse(header.toString('utf8')) as {
      __metadata__?: { format?: string }
    }
    return about?.format === 'mlx'
  } catch {
    return false
  } finally {
    if (file !== undefined) fs.closeSync(file)
  }
}

/** The extra engines this folder has, each with its program. */
export function extraEngines(folder: EngineFolder): Partial<Record<ExtraEngine, string>> {
  return Object.fromEntries(
    Object.entries(EXTRA_ENGINES)
      .map(([recipe, name]) => [recipe, path.join(folder.dir, 'bin', name, exe(name))] as const)
      .filter(
        ([recipe, program]) =>
          (!folder.only || folder.only.includes(recipe)) &&
          startsOnThisSystem(recipe) &&
          fs.existsSync(program)
      )
  )
}

function folderEngine(name: string, whole: string): ExtraEngine | undefined {
  if (name.endsWith('.litertlm')) return 'litert'
  if (fs.existsSync(path.join(whole, 'meta.yaml'))) return 'anemll'
  return isMlxModel(whole) ? 'mlx' : undefined
}

/** Chat models that only an extra engine runs, by what is in the models folder: a LiteRT file, or a
 *  folder of Core ML parts with ANEMLL's meta.yaml at its top, or a folder saved by MLX. The models
 *  manager knows single files. */
export function extraEngineModels(modelsDir: string): HostModel[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(modelsDir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.flatMap(({ name }) => {
    const whole = path.join(modelsDir, name)
    const recipe = folderEngine(name, whole)
    return recipe ? [{ id: name, kind: 'text', files: [{ name, path: whole }], recipe }] : []
  })
}

/** The models this folder serves: all of them, or only those of the engines it names (a Mac's folder runs
 *  MLX models, and the app's own llama.cpp keeps every GGUF). */
export function servedBy(folder: EngineFolder, models: HostModel[]): HostModel[] {
  const { only } = folder
  return only ? models.filter(({ recipe }) => recipe && only.includes(recipe)) : models
}

/** Lemonade's own model list, for the installed models whose files say all it needs to run them.
 *  `extra` names the engines beside the core ones that this computer's engine folder has. */
export function lemonadeModels(
  models: readonly HostModel[],
  extra: readonly string[] = []
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const add = (id: string, recipe: string, labels: string[], files: object): void => {
    out[id] = { ...files, labels: ['custom', ...labels], recipe, source: 'local_path' }
  }
  for (const { id, kind, files, checkpoints: named, options, recipe } of models) {
    if (recipe) {
      if (extra.includes(recipe)) add(id, recipe, [], { checkpoint: files[0]!.path })
      continue
    }
    if (kind === 'video' && named) {
      add(id, 'sd-cpp', ['video'], { checkpoints: named })
      continue
    }
    if (kind === 'voice' && named) {
      if (extra.includes('executorch')) add(id, 'executorch', ['tts'], { checkpoints: named })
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
    } else if (kind === 'embedding' && main.name.endsWith('.onnx')) {
      // The same model in our core's own form came first and stays.
      if (extra.includes('onnxruntime') && !(id in out))
        add(id, 'onnxruntime', ['embeddings'], { checkpoint: main.path })
    } else if (kind === 'reranking' && main.name.endsWith('.gguf')) {
      add(id, 'llamacpp', ['reranking'], { checkpoint: main.path })
    } else if (kind === 'voice' && main.name.endsWith('.gguf') && projector) {
      const checkpoints = { main: main.path, mmproj: projector.path }
      add(id, 'llamacpp', ['tts'], { checkpoints })
    } else if (kind === 'transcription' && /^ggml-.*\.bin$/.test(path.basename(main.name))) {
      add(id, 'whispercpp', ['transcription'], {
        checkpoint: main.path,
        recipe_options: { whispercpp_args: whisperArgs() }
      })
    } else if (kind === 'image' && /\.(gguf|safetensors)$/.test(main.name)) {
      add(id, 'sd-cpp', ['image'], { checkpoint: main.path })
    }
  }
  return out
}

/** Each model's main file, from the list Lemonade was started with. */
function mainFiles(models: string): Record<string, string> {
  const list = JSON.parse(models) as Record<
    string,
    { checkpoint?: string; checkpoints?: { main?: string } }
  >
  return Object.fromEntries(
    Object.entries(list).map(([id, model]) => [
      id,
      model.checkpoint ?? model.checkpoints?.main ?? ''
    ])
  )
}

/** Each model's engine, from the same list. */
function modelRecipes(models: string): Record<string, string> {
  const list = JSON.parse(models) as Record<string, { recipe: string }>
  return Object.fromEntries(Object.entries(list).map(([id, { recipe }]) => [id, recipe]))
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

/** One of the folder's three engines. The same folder names as the app's other engines, so its own launchers find these too (binRoots). */
function engineBin({ dir, backend }: EngineFolder, name: string): string {
  const suffix = backend === 'cuda' || backend === 'cpu' ? `-${backend}` : ''
  return path.join(dir, 'bin', name + suffix, exe(`${name}-server`))
}

/** The chip this computer can run the folder's engines on: the one they were built for, or the processor
 *  when the engine itself finds no such graphics card. The same engines run on both. */
async function usableChip(folder: EngineFolder): Promise<string> {
  const card = ({ cuda: 'CUDA', vulkan: 'Vulkan' } as const)[folder.backend]
  if (!card || (await gpuDeviceAvailable(engineBin(folder, 'llama'), card, process.platform))) {
    return folder.backend
  }
  return 'cpu'
}

/** Lemonade's settings for this folder. A folder that serves only some engines (`only`) is given no core
 *  engine, so it never starts one in place of the app's own. */
export function lemonadeConfig(
  folder: EngineFolder,
  chip: string,
  port: number
): Record<string, unknown> {
  const engine = (name: string): Record<string, unknown> => {
    const bin = engineBin(folder, name)
    return { backend: chip, [`${chip}_bin`]: bin, cpu_bin: bin }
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
    // Search uses two models at once: with one slot a kind, each question reloaded one (2.8 s). When a
    // model does not fit beside the others, Lemonade drops them all and tries again.
    max_loaded_models: 2,
    ...(folder.only
      ? {}
      : {
          llamacpp: { ...engine('llama'), prefer_system: false },
          sdcpp: engine('sd'),
          // The Mac speech program is one build for the graphics chip and the Neural Engine: a request says which.
          whispercpp: {
            ...engine('whisper'),
            ...(chip === 'metal' ? { ane_bin: engineBin(folder, 'whisper') } : {})
          }
        }),
    ...Object.fromEntries(
      Object.entries(extraEngines(folder)).map(([recipe, program]) => [
        recipe,
        Object.fromEntries(
          (EXTRA_BACKENDS[recipe] ?? ['cpu']).map((backend) => [`${backend}_bin`, program])
        )
      ])
    )
  }
}

/** The API of a build that has one, while it is not running: what it would have done, and why it did not. */
export interface EngineApiDown {
  device: string
  models: readonly string[]
  reason: string
}

/** Lemonade as the app's own child: started on first use, locked with a key only the app holds. */
/** A process killed by a signal keeps exitCode null and sets signalCode instead: both mean it is gone. */
function alive(child: ChildProcess | null | undefined): child is ChildProcess {
  return !!child && child.exitCode === null && child.signalCode === null
}

export class LemonadeProcess {
  private child: ChildProcess | null = null
  private host: LemonadeHost | null = null
  private models = ''
  /** The models it was last to lead with, whether or not it started. */
  private wanted: readonly string[] = []
  private modelsReadAt = 0
  /** Why the last start failed, and when it may be tried again: until then nothing waits for it. */
  private failure: { reason: string; retryAt: number } | null = null
  /** The chip it last started on. A failed start leaves it alone, so the reason still reaches the reply. */
  private found: string | null = null
  private readonly starting = new Mutex()
  private addingMlx: Promise<MlxEngineStatus> | null = null
  /** How far the install in progress is: the engine folder first, then MLX itself. */
  private mlxProgress: Pick<MlxEngineStatus, 'step' | 'percent' | 'waiting'> = {}

  constructor(
    private readonly folder: () => EngineFolder | null,
    private readonly installed: () => Promise<HostModel[]>,
    /** Its settings, cache and log. */
    private readonly workDir: () => string,
    /** Whether MLX can run on this computer: a Mac with an Apple chip on macOS 15 or later. */
    private readonly mlxHere: () => boolean = mlxRunsHere
  ) {}

  /** Whether it is up now, so asking it costs no wait for a start. */
  get running(): boolean {
    return this.host !== null && alive(this.child)
  }

  /** The chip its engines run on here: what they were built for until it has started. */
  get chip(): string | undefined {
    return this.found ?? this.folder()?.backend
  }

  /** Why it is not running, in words for the log. */
  get notRunningBecause(): string {
    return this.failure?.reason ?? 'The engine API is still starting.'
  }

  /** What a reply needs to say that the API was skipped; undefined while it runs or when there is none. */
  get down(): EngineApiDown | undefined {
    const folder = this.running ? null : this.folder()
    if (!folder) return undefined
    return {
      device: this.found ?? folder.backend,
      models: this.wanted,
      reason: this.notRunningBecause
    }
  }

  /** Whether MLX is here, on its way, or still to add; undefined where it cannot run. Where it can, it is
   *  always offered: with no engine folder yet, adding MLX downloads that first. */
  get mlx(): MlxEngineStatus | undefined {
    if (!this.mlxHere()) return undefined
    if (this.addingMlx) return { state: 'installing', ...this.mlxProgress }
    return { state: this.folder() && this.hasMlx() ? 'installed' : 'missing' }
  }

  private hasMlx(): boolean {
    const mark = path.join(this.workDir(), 'cache', 'bin', 'mlx', 'metal', 'active.json')
    return fs.existsSync(mark)
  }

  /** The installed mlx-lm package folder (site-packages/mlx_lm): its model files say which kinds it can load. */
  mlxLm(): string | undefined {
    const metal = path.join(this.workDir(), 'cache', 'bin', 'mlx', 'metal')
    try {
      const { env } = JSON.parse(fs.readFileSync(path.join(metal, 'active.json'), 'utf8')) as {
        env?: string
      }
      if (!env) return undefined
      const lib = path.join(metal, 'envs', env, 'venv', 'lib')
      const python = fs.readdirSync(lib).find((name) => name.startsWith('python3'))
      const dir = python && path.join(lib, python, 'site-packages', 'mlx_lm')
      return dir && fs.existsSync(dir) ? dir : undefined
    } catch {
      return undefined
    }
  }

  /** Installs MLX because a person asked: the engine folder from the engine store when there is none yet
   *  (`getEngine`), then MLX itself. `onChange` hears each step of progress. Asking again while it runs
   *  waits for the same install. */
  addMlx(
    getEngine: (
      percent: (done: number) => void,
      waiting: () => void
    ) => Promise<void> = async () => {},
    onChange: () => void = () => {}
  ): Promise<MlxEngineStatus | undefined> {
    if (this.mlx?.state === 'missing') {
      const progress = (step: 'engine' | 'mlx') => (percent: number) => {
        this.mlxProgress = { step, percent: Math.max(0, Math.min(100, Math.round(percent))) }
        onChange()
      }
      this.mlxProgress = { step: this.folder() ? 'mlx' : 'engine', percent: 0 }
      // Started on the next turn, so the status already reads "installing" when the first progress arrives.
      this.addingMlx = Promise.resolve()
        .then(() =>
          this.folder()
            ? undefined
            : getEngine(progress('engine'), () => {
                this.mlxProgress = { step: 'engine', percent: 0, waiting: true }
                onChange()
              })
        )
        .then(() => {
          if (!this.folder()) throw new Error('The MLX engine did not download.')
          this.failure = null
          progress('mlx')(0)
          return this.ensure()
        })
        .then((host) => {
          if (!host) throw new Error(this.notRunningBecause)
          return installMlx(host, () => this.hasMlx(), progress('mlx'))
        })
        .then<MlxEngineStatus, MlxEngineStatus>(
          () => ({ state: 'installed' }),
          (error: Error) => ({ state: 'missing', error: error.message })
        )
        .finally(() => {
          this.addingMlx = null
          this.mlxProgress = {}
          onChange()
        })
      onChange()
    }
    return this.addingMlx ?? Promise.resolve(this.mlx)
  }

  /** The running host; undefined when this build has no engine folder or Lemonade will not start.
   *  `fresh` is a person asking for a model now: it reads the installed models again, and tries again at
   *  once after a failed start. */
  ensure({ fresh = false }: { fresh?: boolean } = {}): Promise<LemonadeHost | undefined> {
    return this.starting.runExclusive(async () => {
      const folder = this.folder()
      if (!folder || (!fresh && Date.now() < (this.failure?.retryAt ?? 0))) return undefined
      const recent = !fresh && Date.now() - this.modelsReadAt < MODELS_FRESH_MS
      if (this.host && this.running && recent) {
        return this.host
      }
      this.modelsReadAt = Date.now()
      const models = JSON.stringify(
        lemonadeModels(servedBy(folder, [...folder.models, ...(await this.installed())]), [
          ...Object.keys(extraEngines(folder)),
          ...(this.mlxHere() ? ['mlx'] : [])
        ]),
        null,
        2
      )
      this.wanted = Object.entries(modelRecipes(models))
        .filter(([, recipe]) => lemonadeRecipeLeads(recipe))
        .map(([id]) => id)
      if (this.host && alive(this.child)) {
        // Lemonade reads its model list at start. A job in progress is never cut for a new model.
        if (models === this.models || (await this.busy())) return this.host
      }
      await this.stop()
      return this.start(folder, models)
    })
  }

  /** Frees every model it holds, and fails when they may still be in memory. It stays up, and loads one
   *  again when asked. */
  async unload(): Promise<void> {
    if (!this.host || !this.running) return
    const child = this.child
    const answer = await fetch(`${this.host.url}/api/v1/unload`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.host.key ? { authorization: `Bearer ${this.host.key}` } : {})
      },
      body: '{}'
    }).catch((error: unknown) => {
      // Gone while it was asked: so is everything it held.
      if (!alive(child)) return null
      throw error
    })
    if (!answer) return
    await answer.body?.cancel()
    if (!answer.ok) throw new Error(`The engine kept its models loaded (HTTP ${answer.status}).`)
  }

  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    this.host = null
    if (!alive(child)) return
    const gone = new Promise((resolve) => child.once('exit', resolve))
    // lemond stops its engines on SIGTERM.
    child.kill('SIGTERM')
    await gone
  }

  private async start(folder: EngineFolder, models: string): Promise<LemonadeHost | undefined> {
    // A crashed app leaves lemond running, and lemond its engines: those are orphans only once it is gone.
    const ours = (command: string): boolean => command.startsWith(folder.dir + path.sep)
    if (reapOrphanEngines(ours) > 0) reapOrphanEngines(ours)
    const port = await pickFreePort(FIRST_PORT, engineCanListen)
    if (port === null) return undefined
    const chip = await usableChip(folder)
    const key = randomBytes(24).toString('hex')
    const work = this.workDir()
    const config = path.join(work, 'config')
    const cache = path.join(work, 'cache')
    fs.mkdirSync(config, { recursive: true })
    fs.mkdirSync(cache, { recursive: true })
    const settings = JSON.stringify(lemonadeConfig(folder, chip, port), null, 2)
    fs.writeFileSync(path.join(config, 'config.json'), settings)
    fs.writeFileSync(path.join(config, 'user_models.json'), models)
    const log = fs.openSync(path.join(work, 'lemonade.log'), 'w')
    const env = engineSpawnEnv({
      platform: process.platform,
      binDir: path.join(folder.dir, 'bin'),
      currentEnv: process.env
    })
    const child = spawn(
      path.join(folder.dir, exe('lemond')),
      ['--port', String(port), '--host', '127.0.0.1', '--no-broadcast', cache, config],
      {
        cwd: folder.dir,
        env: {
          ...process.env,
          ...env,
          PATH: pathWithFfmpeg(env.PATH ?? process.env.PATH),
          LEMONADE_API_KEY: key,
          LLAMA_API_KEY: key
        },
        stdio: ['ignore', log, log],
        windowsHide: true
      }
    )
    fs.closeSync(log)
    const spawned = { failed: false }
    child.once('error', () => (spawned.failed = true))
    this.child = child
    const host = {
      url: `http://127.0.0.1:${port}`,
      key,
      ours: mainFiles(models),
      recipes: modelRecipes(models)
    }
    for (let i = 0; i < READY_TRIES && !spawned.failed && alive(child); i++) {
      if (await this.health(host)) {
        this.host = host
        this.found = chip
        this.models = models
        this.failure = null
        return host
      }
      await new Promise((resolve) => setTimeout(resolve, READY_WAIT_MS))
    }
    // The reason goes into replies, which other devices read: where the log is stays here.
    const reason = 'The engine API did not start.'
    console.error(`[lemonade] ${reason} See ${path.join(work, 'lemonade.log')}`)
    if (spawned.failed) this.child = null
    await this.stop()
    this.failure = { reason, retryAt: Date.now() + RETRY_MS }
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
    if (this.addingMlx) return true
    const health = this.host ? await this.health(this.host) : undefined
    return Boolean(health?.all_models_loaded?.some((model) => model.is_busy))
  }
}
