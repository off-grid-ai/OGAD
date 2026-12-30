// Host-agnostic path/resource resolution for the gateway runtime.
//
// The runtime (llm, imagegen, tts, embeddings, active-models, model-server,
// rag/extractors, mflux) must run BOTH embedded in Electron AND standalone
// (the future @offgrid/gateway: a Node CLI / Docker image). This is the single
// seam that hides where data + bundled binaries live, so none of those modules
// import `electron` directly.
//
// Resolution order: explicit configure() → env vars → Electron `app` → cwd.
import path from 'path'
import fs from 'fs'
import { createRequire } from 'module'
import enginePins from '../../resources/engine-pins.json'

const loadOptionalModule = createRequire(import.meta.url)

interface OptionalElectronApp {
  getPath?: (name: 'userData') => string
  getAppPath?: () => string
  isPackaged?: boolean
}

function optionalElectronApp(): OptionalElectronApp | undefined {
  return (loadOptionalModule('electron') as { app?: OptionalElectronApp }).app
}

/** Whether this is an installed app rather than a dev or test build. False outside Electron. */
export function isPackagedHost(): boolean {
  try {
    return optionalElectronApp()?.isPackaged === true
  } catch {
    return false
  }
}

interface RuntimeConfig {
  dataDir?: string // writable per-user dir (models, caches, generated output)
  modelsDir?: string // Electron host may place model files outside the profile
  binRoots?: string[] // dirs to search for bundled binaries (llama-server, ffmpeg, …)
  resourceDirs?: string[] // dirs to search for bundled resources (tts-worker.mjs, …)
}

let cfg: RuntimeConfig = {}

function developmentBinRoots(root: string): string[] {
  return process.platform === 'linux'
    ? [path.join(root, 'build', 'linux-bin'), path.join(root, 'resources', 'bin')]
    : [path.join(root, 'resources', 'bin')]
}

/** Host calls this once at startup. Electron host passes app paths; a standalone
 *  host passes its own. Any field left out falls back to env/electron/cwd. */
export function configureRuntime(c: RuntimeConfig): void {
  cfg = { ...cfg, ...c }
}

// Lazily probe Electron without a hard dependency (so the module loads in plain Node).
function electron(): { dataDir: string; binRoots: string[]; resourceDirs: string[] } | null {
  try {
    const app = optionalElectronApp()
    if (!app?.getPath) return null
    const packaged = app.isPackaged === true
    return {
      dataDir: app.getPath('userData'),
      binRoots: packaged
        ? [path.join(process.resourcesPath, 'bin')]
        : [
            ...developmentBinRoots(app.getAppPath?.() ?? process.cwd()),
            ...developmentBinRoots(process.cwd())
          ],
      resourceDirs: packaged
        ? [process.resourcesPath]
        : [
            path.join(app.getAppPath?.() ?? process.cwd(), 'resources'),
            path.join(process.cwd(), 'resources')
          ]
    }
  } catch {
    return null
  }
}

/** Writable per-user data dir (models, caches, generated images, settings). */
export function dataDir(): string {
  if (cfg.dataDir) return cfg.dataDir
  if (process.env.OFFGRID_DATA_DIR) return process.env.OFFGRID_DATA_DIR
  const e = electron()
  if (e) return e.dataDir
  return path.join(process.cwd(), '.offgrid')
}

/** The models directory under the data dir. */
export function modelsDir(): string {
  if (cfg.modelsDir) return cfg.modelsDir
  if (process.env.OFFGRID_MODELS_DIR) return process.env.OFFGRID_MODELS_DIR
  return path.join(dataDir(), 'models')
}

/** Explicit storage choice; the default models path may be created on first download. */
export function chosenModelsDir(): string | undefined {
  return cfg.modelsDir
}

/** A chosen folder must stay present. Never recreate its path after a drive is removed. */
export function modelStorageError(directory = cfg.modelsDir): string | null {
  if (!directory) return null
  try {
    if (!fs.statSync(directory).isDirectory()) throw new Error('not a folder')
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK)
    return null
  } catch (error) {
    // macOS privacy (iCloud Drive, Documents) refuses with EPERM: the folder is there, but blocked.
    if (process.platform === 'darwin' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      return `macOS blocked access to the model folder: ${directory}. Allow it in Privacy & Security, or choose another folder.`
    }
    return `The selected model folder is unavailable: ${directory}. Connect the drive or choose another folder.`
  }
}

export function requireModelStorage(directory?: string): void {
  const error = modelStorageError(directory)
  if (error) throw new Error(error)
}

/** Our one-core engines (`engine.json` names their chip and models): installed from the engine store as an
 *  `engine/` folder, or carried by this build. */
export function engineFolderDir(): string | null {
  const installed = (process.env.OFFGRID_ENGINE_ROOTS ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((root) => path.join(root, 'engine'))
    .find((folder) => fs.existsSync(path.join(folder, 'engine.json')))
  const dir = process.env.OFFGRID_ENGINE_FOLDER ?? installed ?? resourceFile('engine')
  return dir && fs.existsSync(path.join(dir, 'engine.json')) ? dir : null
}

/** The pin each engine the app ships with was fetched or built at (resources/engine-pins.json), by its folder. */
function shippedRef(folder: string): string | undefined {
  if (folder === 'llama-openvino') return enginePins.llamaOpenvino.ref
  if (folder.startsWith('llama')) return enginePins.llama.ref
  if (folder.startsWith('sd')) return enginePins.sd.ref
  if (folder.startsWith('whisper')) return enginePins.whisper.ref
  return undefined
}

/** Which engine a program belongs to, as `<folder>-<version>`: an updated engine's from its store folder, one the
 *  app shipped with from its pin; 'app' for a shipped program whose engine has no pin. */
export function engineBuild(program: string): string {
  const root = (process.env.OFFGRID_ENGINE_ROOTS ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .find((dir) => program.startsWith(dir + path.sep))
  // The folder is named for the platform the engine was published for (engineFolderName).
  if (root) return path.basename(root).replace(/^(darwin|linux|win32)-/, '')
  const folder = path.basename(path.dirname(program))
  const ref = shippedRef(folder)
  return ref ? `${folder}-${ref}` : 'app'
}

/** How new an engine folder is, from a version such as `b13740-ogai2`: the installer writes it in engine.json, the
 *  engine store in the folder's name. */
function engineAge(dir: string): number[] {
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'engine.json'), 'utf8'))
  const [, build = 0, ours = 0] =
    /b(\d+)-ogai(\d+)$/.exec(version ?? path.basename(path.dirname(dir))) ?? []
  return [Number(build), Number(ours)]
}

/** The engines OGAI-E runs: the ones every installer carries for it, or newer ones from the engine store. Apart from
 *  engineFolderDir(), so that a kind of model changes engine when its code moves to the SDK, not on the day the
 *  installer brings the folder. */
export function ogaiEngineDir(): string | null {
  const shipped = resourceFile('ogai-e')
  const other = engineFolderDir()
  if (process.env.OFFGRID_ENGINE_FOLDER || !shipped || !other) return other ?? shipped
  const [build, ours] = engineAge(shipped)
  const [otherBuild, otherOurs] = engineAge(other)
  const newer = otherBuild === build ? otherOurs! > ours! : otherBuild! > build!
  return newer ? other : shipped
}

/** Which engine our API runs from. */
export function apiBuild(): string | undefined {
  const dir = engineFolderDir()
  return dir ? engineBuild(dir) : undefined
}

/** Dirs to search for bundled binaries (binary lives under one of these). Our one-core engines lead; the
 *  app's other engines stay behind them as the fallback. */
export function binRoots(): string[] {
  if (cfg.binRoots?.length) return cfg.binRoots
  const own = engineFolderDir()
  return [...(own ? [path.join(own, 'bin')] : []), ...appBinRoots()]
}

function appBinRoots(): string[] {
  if (process.env.OFFGRID_BIN_DIR) return [process.env.OFFGRID_BIN_DIR]
  const e = electron()
  const bundledRoots = e?.binRoots ?? developmentBinRoots(process.cwd())
  const performancePack = process.env.OFFGRID_PERFORMANCE_PACK_BIN
  // Engines updated from the runtime store come first; the pack's own engines stay behind them
  // as the fallback (see engine-updates.ts).
  const updatedEngines = (process.env.OFFGRID_ENGINE_ROOTS ?? '')
    .split(path.delimiter)
    .filter(Boolean)
  return [...updatedEngines, ...(performancePack ? [performancePack] : []), ...bundledRoots]
}

/** Append the platform executable extension to a bundled binary's base name:
 *  `.exe` on Windows, nothing on macOS/Linux. Use this at every spawn site so
 *  `llama-server` resolves to `llama-server.exe` on win32. */
export function exe(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name
}

/** Resolve a bundled resource file by name across the resource dirs, or null. */
export function resourceFile(name: string): string | null {
  for (const d of resourceDirs()) {
    const p = path.join(d, name)
    try {
      if (fs.existsSync(p)) return p
    } catch {
      /* ignore */
    }
  }
  return null
}

export interface ApplicationCodeLocation {
  packagedAppPath: string | null
  packagedName: string
  developmentName: string
  developmentDirs: string[]
}

/** Pure trust rule used by applicationCodeFile and its security regression test. */
export function resolveApplicationCodeFile(location: ApplicationCodeLocation): string | null {
  const candidates = location.packagedAppPath
    ? [path.join(location.packagedAppPath, 'out', 'main', location.packagedName)]
    : location.developmentDirs.map((dir) => path.join(dir, location.developmentName))
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      /* keep looking */
    }
  }
  return null
}

/** Resolve executable application code. A packaged Electron host must never honor
 * environment/config resource overrides here: that would let external JavaScript
 * bypass the integrity-checked ASAR. Development and standalone hosts keep the
 * ordinary resource override seam. */
export function applicationCodeFile(packagedName: string, developmentName: string): string | null {
  try {
    const app = optionalElectronApp()
    if (app?.isPackaged === true) {
      return resolveApplicationCodeFile({
        packagedAppPath: app.getAppPath?.() ?? null,
        packagedName,
        developmentName,
        developmentDirs: []
      })
    }
  } catch {
    /* development or standalone host */
  }
  return resolveApplicationCodeFile({
    packagedAppPath: null,
    packagedName,
    developmentName,
    developmentDirs: resourceDirs()
  })
}

/** Whether running inside a packaged app (affects quarantine handling on macOS). */
export function isPackaged(): boolean {
  if (process.env.OFFGRID_PACKAGED) return process.env.OFFGRID_PACKAGED === '1'
  try {
    return optionalElectronApp()?.isPackaged === true
  } catch {
    return false
  }
}

/** Dirs to search for bundled resources (e.g. tts-worker.mjs). */
export function resourceDirs(): string[] {
  if (cfg.resourceDirs?.length) return cfg.resourceDirs
  if (process.env.OFFGRID_RESOURCE_DIR) return [process.env.OFFGRID_RESOURCE_DIR]
  const e = electron()
  if (e) return e.resourceDirs
  return [path.join(process.cwd(), 'resources')]
}
