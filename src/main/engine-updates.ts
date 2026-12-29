// Keeps the inference engines (llama.cpp, stable-diffusion.cpp, whisper.cpp) current between
// app releases, on macOS, Linux and Windows.
//
// The runtime store publishes a signed engine index per platform (see src/shared/engine-updates.ts).
// When "Keep engines up to date" is on (the default), the app checks it shortly after launch and
// every few hours, downloads only the files it does not already have, starts the new engine once
// to prove it runs, and then makes it the first engine searched. The previous release stays on
// disk, and the CUDA pack's and the app's own engines stay behind both, so a launch that fails
// falls back. CUDA engines install only on a machine with an NVIDIA GPU and the CUDA pack. The index
// also names the current CUDA pack, which is handed to the pack's own installer.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  engineFileUrl,
  engineFolderName,
  engineIndexUrl,
  enginesToInstall,
  downgradesShippedLlama,
  type ShippedLlamaPins,
  ENGINE_SIGNING_PUBLIC_KEY,
  parseEngineIndex,
  verifyEngineIndexSignature,
  type EngineFile,
  type EngineIndex,
  type EnginePlatform,
  type EngineRelease,
  type EngineUpdateStatus
} from '../shared/engine-updates'
import type { PerformancePackAsset } from '../shared/performance-pack'
import { engineSpawnEnv } from './llm/spawn-env'
import { WINDOWS_DLL_MISSING_REASON, windowsDllMissingExit } from './llama-error'

const execFileAsync = promisify(execFile)
const FIRST_CHECK_DELAY_MS = 60_000
const CHECK_INTERVAL_MS = 6 * 60 * 60_000
const INDEX_TIMEOUT_MS = 15_000
const FILE_IDLE_TIMEOUT_MS = 60_000
const SMOKE_TEST_TIMEOUT_MS = 30_000

/** Everything outside this module the updater touches, injectable for tests. */
export interface EngineUpdaterDeps {
  platform: NodeJS.Platform
  /** The folder that holds `engines/`. */
  dataDir: () => string
  appVersion: () => string
  /** The llama.cpp builds this app ships (their pins); a store llama older than its own is never installed or run. */
  shippedLlama?: ShippedLlamaPins
  enabled: () => boolean
  setEnabled: (enabled: boolean) => void
  /** CUDA engines only help machines with an NVIDIA GPU. */
  hasNvidiaGpu: () => boolean
  /** The installed CUDA pack's bin folder, whose identical files are reused instead of downloaded. */
  packBin: () => string | null
  /** Receives the CUDA pack the index names. */
  onPerformancePack?: (asset: PerformancePackAsset) => void
  fetch?: typeof fetch
  indexUrl?: (platform: EnginePlatform) => string
  fileUrl?: (sha256: string) => string
  publicKey?: string
  fileIdleTimeoutMs?: number
  /** Windows: a folder holding the Microsoft Visual C++ runtime DLLs this app ships beside its own
   *  engines, for a downloaded engine that came without them. */
  vcRuntimeDir?: () => string | null
}

/** The Microsoft Visual C++ runtime DLLs a Windows engine loads (the set the build copies). */
const VC_RUNTIME_DLL = /^(msvcp140(_\w+)?|vcruntime140(_1)?|concrt140|vcomp140)\.dll$/i

/**
 * Windows: give each folder of a staged engine that holds a program, but not the Microsoft Visual
 * C++ runtime, the runtime DLLs from `vcRuntimeDir`. Without them Windows stops the program at once
 * (0xC0000135) unless the redistributable happens to be installed. Returns the folders supplied.
 */
export function supplyVcRuntime(
  staging: string,
  files: readonly { path: string }[],
  vcRuntimeDir: string | null
): string[] {
  if (!vcRuntimeDir || !fs.existsSync(vcRuntimeDir)) return []
  const runtime = fs.readdirSync(vcRuntimeDir).filter((name) => VC_RUNTIME_DLL.test(name))
  if (!runtime.length) return []
  const folders = new Set(
    files.filter((file) => /\.exe$/i.test(file.path)).map((file) => path.posix.dirname(file.path))
  )
  const supplied: string[] = []
  for (const folder of folders) {
    const dir = path.join(staging, ...folder.split('/'))
    const present = new Set(fs.readdirSync(dir).map((name) => name.toLowerCase()))
    if (present.has('vcruntime140.dll')) continue
    for (const name of runtime)
      if (!present.has(name.toLowerCase()))
        fs.copyFileSync(path.join(vcRuntimeDir, name), path.join(dir, name))
    supplied.push(folder)
  }
  return supplied
}

interface InstalledEngines {
  platform: EnginePlatform
  /** Active release per engine id, plus the one it replaced for rollback. */
  engines: Record<string, { version: string; folder: string; previousFolder?: string }>
}

export interface EngineUpdater {
  status(): EngineUpdateStatus
  /** Folders to search for engine binaries, before the CUDA pack. */
  activeRoots(): string[]
  check(): Promise<EngineUpdateStatus>
  /** Installs one on-demand engine a person asked for, even with updates off; `percent` hears the download. */
  add(id: string, percent?: (done: number) => void, waiting?: () => void): Promise<void>
  setEnabled(enabled: boolean): Promise<EngineUpdateStatus>
  onChanged(callback: (status: EngineUpdateStatus) => void): void
  start(): void
  stop(): void
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export function createEngineUpdater(deps: EngineUpdaterDeps): EngineUpdater {
  const doFetch = deps.fetch ?? fetch
  const platform: EnginePlatform | null =
    deps.platform === 'darwin' || deps.platform === 'linux' || deps.platform === 'win32'
      ? deps.platform
      : null
  const root = (): string => path.join(deps.dataDir(), 'engines')
  const filesDir = (): string => path.join(root(), 'files')
  const recordPath = (): string => path.join(root(), 'installed.json')
  let phase: EngineUpdateStatus['phase'] = 'idle'
  let error: string | undefined
  let lastCheckedAt: number | undefined
  let downloadedBytes = 0
  let totalBytes = 0
  let running: Promise<EngineUpdateStatus> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let notify: ((status: EngineUpdateStatus) => void) | undefined

  function readRecord(): InstalledEngines | null {
    if (!platform) return null
    try {
      const record: unknown = JSON.parse(fs.readFileSync(recordPath(), 'utf8'))
      const candidate = record as Partial<InstalledEngines> | null
      return candidate?.platform === platform &&
        candidate.engines &&
        typeof candidate.engines === 'object'
        ? (candidate as InstalledEngines)
        : null
    } catch {
      return null
    }
  }

  function writeRecord(record: InstalledEngines): void {
    fs.mkdirSync(root(), { recursive: true })
    const temporary = `${recordPath()}.partial`
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`)
    fs.renameSync(temporary, recordPath())
  }

  function installedVersions(): Record<string, string> {
    return Object.fromEntries(
      Object.entries(readRecord()?.engines ?? {}).map(([id, engine]) => [id, engine.version])
    )
  }

  function status(): EngineUpdateStatus {
    const enabled = deps.enabled()
    const base = {
      enabled,
      installed: installedVersions(),
      downloadedBytes,
      totalBytes,
      ...(lastCheckedAt ? { lastCheckedAt } : {}),
      ...(error ? { error } : {})
    }
    if (!platform) return { ...base, phase: 'unsupported' }
    if (!enabled && phase !== 'downloading' && phase !== 'installing') {
      return { ...base, phase: 'disabled' }
    }
    return { ...base, phase }
  }

  const publish = (): void => notify?.(status())

  function activeRoots(): string[] {
    const record = readRecord()
    if (!record) return []
    // A machine that gained the CUDA pack keeps its earlier engine beside the CUDA one, which leads.
    const cudaFirst = ([id]: [string, unknown]): number => (id.endsWith('-cuda') ? 0 : 1)
    return Object.entries(record.engines)
      .filter(
        ([id, engine]) =>
          !downgradesShippedLlama({ id, version: engine.version }, deps.shippedLlama)
      )
      .sort((a, b) => cudaFirst(a) - cudaFirst(b))
      .map(([, engine]) => path.join(root(), engine.folder))
      .filter((folder) => fs.existsSync(folder))
  }

  /** The published index, or null when the store publishes none for this platform (HTTP 404). */
  async function fetchIndex(): Promise<EngineIndex | null> {
    const url = (deps.indexUrl ?? engineIndexUrl)(platform!)
    const get = async (target: string): Promise<Buffer | null> => {
      const response = await doFetch(target, {
        cache: 'no-store',
        signal: AbortSignal.timeout(INDEX_TIMEOUT_MS)
      })
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`The engine store returned HTTP ${response.status}.`)
      return Buffer.from(await response.arrayBuffer())
    }
    const [body, signature] = await Promise.all([get(url), get(`${url}.sig`)])
    if (body === null) return null
    if (signature === null) throw new Error('The engine store returned HTTP 404.')
    if (
      !verifyEngineIndexSignature(
        body,
        signature.toString('utf8'),
        deps.publicKey ?? ENGINE_SIGNING_PUBLIC_KEY
      )
    ) {
      throw new Error('The engine index signature is not valid.')
    }
    const index = parseEngineIndex(JSON.parse(body.toString('utf8')), platform!)
    if (!index) throw new Error('The engine index could not be read.')
    return index
  }

  /**
   * The cached copy of `file`. An identical file already on disk, in the CUDA pack or in the
   * engine's current release, is copied instead of downloaded.
   */
  async function ensureFile(file: EngineFile, release: EngineRelease): Promise<string> {
    const target = path.join(filesDir(), file.sha256)
    if (fs.existsSync(target) && fs.statSync(target).size === file.size) {
      downloadedBytes += file.size
      publish()
      return target
    }
    fs.mkdirSync(filesDir(), { recursive: true })
    const partial = `${target}.partial`
    const currentFolder = readRecord()?.engines[release.id]?.folder
    const packFolder = deps.packBin()
    // Our one-core engines keep their engines under `engine/bin/`; the pack's own bin folder is the same level.
    const packPath = file.path.replace(/^engine\/bin\//, '')
    const localCopies = [
      ...(packFolder ? [path.join(packFolder, ...packPath.split('/'))] : []),
      ...(currentFolder ? [path.join(root(), currentFolder, ...file.path.split('/'))] : [])
    ]
    for (const copy of localCopies) {
      if (!fs.existsSync(copy) || fs.statSync(copy).size !== file.size) continue
      if ((await sha256Of(copy)) !== file.sha256) continue
      await fs.promises.copyFile(copy, partial)
      await fs.promises.rename(partial, target)
      downloadedBytes += file.size
      publish()
      return target
    }
    const controller = new AbortController()
    const idleTimeout = deps.fileIdleTimeoutMs ?? FILE_IDLE_TIMEOUT_MS
    let idle = setTimeout(() => controller.abort(), idleTimeout)
    const hash = createHash('sha256')
    let received = 0
    let out: fs.WriteStream | undefined
    try {
      const response = await doFetch((deps.fileUrl ?? engineFileUrl)(file.sha256), {
        signal: controller.signal
      })
      if (!response.ok || !response.body) {
        throw new Error(`Downloading ${file.path} failed with HTTP ${response.status}.`)
      }
      const output = fs.createWriteStream(partial)
      out = output
      // A write that fails (a full disk) fails this download; without a listener it would end the app.
      const writeFailed = new Promise<never>((_resolve, reject) => output.once('error', reject))
      writeFailed.catch(() => {})
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(idle)
        idle = setTimeout(() => controller.abort(), idleTimeout)
        received += chunk.byteLength
        if (received > file.size) throw new Error(`${file.path} is larger than published.`)
        hash.update(chunk)
        if (!output.write(chunk))
          await Promise.race([
            new Promise<void>((resolve) => output.once('drain', () => resolve())),
            writeFailed
          ])
        downloadedBytes += chunk.byteLength
        publish()
      }
      await new Promise<void>((resolve, reject) =>
        output.end((err?: Error | null) => (err ? reject(err) : resolve()))
      )
    } catch (err) {
      out?.destroy()
      fs.rmSync(partial, { force: true })
      throw err
    } finally {
      clearTimeout(idle)
    }
    if (received !== file.size || hash.digest('hex') !== file.sha256) {
      fs.rmSync(partial, { force: true })
      throw new Error(`${file.path} did not match its published checksum.`)
    }
    await fs.promises.rename(partial, target)
    return target
  }

  async function smokeTest(folder: string, release: EngineRelease): Promise<void> {
    const executable = path.join(folder, ...release.smokeTest.split('/'))
    const env = {
      ...process.env,
      ...engineSpawnEnv({
        platform: deps.platform,
        binDir: path.dirname(executable),
        currentEnv: process.env
      })
    }
    try {
      await execFileAsync(executable, ['--version'], {
        env,
        timeout: SMOKE_TEST_TIMEOUT_MS,
        windowsHide: true
      })
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      const detail = windowsDllMissingExit(typeof code === 'number' ? code : null)
        ? WINDOWS_DLL_MISSING_REASON
        : err instanceof Error
          ? err.message.split('\n')[0]
          : String(err)
      throw new Error(`The new ${release.id} engine did not start: ${detail}`)
    }
  }

  async function install(release: EngineRelease): Promise<void> {
    const folderName = engineFolderName(platform!, release)
    const folder = path.join(root(), folderName)
    const staging = path.join(root(), `.staging-${folderName}`)
    fs.rmSync(staging, { recursive: true, force: true })
    for (const file of release.files) {
      const cached = await ensureFile(file, release)
      const destination = path.join(staging, ...file.path.split('/'))
      await fs.promises.mkdir(path.dirname(destination), { recursive: true })
      // The same file under both names, so an install needs room for one copy; some drives have no links.
      await fs.promises
        .link(cached, destination)
        .catch(() => fs.promises.copyFile(cached, destination))
      if (platform !== 'win32') await fs.promises.chmod(destination, file.mode ?? 0o644)
    }
    phase = 'installing'
    publish()
    if (platform !== 'win32') {
      for (const link of release.links ?? []) {
        const destination = path.join(staging, ...link.path.split('/'))
        await fs.promises.mkdir(path.dirname(destination), { recursive: true })
        await fs.promises.symlink(link.target, destination)
      }
    }
    if (platform === 'win32') supplyVcRuntime(staging, release.files, deps.vcRuntimeDir?.() ?? null)
    try {
      await smokeTest(staging, release)
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true })
      throw err
    }
    fs.rmSync(folder, { recursive: true, force: true })
    fs.renameSync(staging, folder)
    const record = readRecord() ?? { platform: platform!, engines: {} }
    const current = record.engines[release.id]
    const previousFolder =
      current && current.folder !== folderName ? current.folder : current?.previousFolder
    record.engines[release.id] = {
      version: release.version,
      folder: folderName,
      ...(previousFolder ? { previousFolder } : {})
    }
    writeRecord(record)
    prune(record)
  }

  /** Remove releases, half-made installs and cached files that neither the active nor the previous release uses. */
  function prune(record: InstalledEngines): void {
    const keep = new Set(
      Object.values(record.engines).flatMap((engine) =>
        engine.previousFolder ? [engine.folder, engine.previousFolder] : [engine.folder]
      )
    )
    for (const entry of fs.readdirSync(root())) {
      if (entry === 'files' || entry === 'installed.json' || keep.has(entry)) continue
      // Installs run one at a time, so a staging folder still here is from an app closed mid-install.
      if (entry.startsWith(`${platform}-`) || entry.startsWith('.staging-'))
        fs.rmSync(path.join(root(), entry), { recursive: true, force: true })
    }
  }

  async function runCheck(): Promise<EngineUpdateStatus> {
    if (!platform || !deps.enabled()) return status()
    phase = 'checking'
    error = undefined
    publish()
    try {
      const index = await fetchIndex()
      // The CUDA pack is optional: failing to record it never stops the engines' own update.
      if (index?.performancePack) {
        try {
          deps.onPerformancePack?.(index.performancePack)
        } catch (packError) {
          console.warn('[engine-updates] CUDA pack offer failed', packError)
        }
      }
      const nvidia = deps.hasNvidiaGpu() && Boolean(deps.packBin())
      const pending = index
        ? enginesToInstall(
            index,
            installedVersions(),
            deps.appVersion(),
            { nvidia },
            deps.shippedLlama
          )
        : []
      if (pending.length) {
        downloadedBytes = 0
        totalBytes = pending
          .flatMap((release) => release.files)
          .reduce((sum, file) => sum + file.size, 0)
        phase = 'downloading'
        publish()
        for (const release of pending) {
          await install(release)
          // A smoke-tested engine serves the next request now, not after the rest of the batch.
          process.env.OFFGRID_ENGINE_ROOTS = activeRoots().join(path.delimiter)
        }
      }
      // Every file now lives in an installed engine folder, which the next update reuses, so the
      // download cache is only worth keeping while an install is unfinished.
      fs.rmSync(filesDir(), { recursive: true, force: true })
      phase = 'up-to-date'
    } catch (err) {
      phase = 'failed'
      error = err instanceof Error ? err.message : 'The engine update failed.'
    } finally {
      lastCheckedAt = Date.now()
      downloadedBytes = 0
      totalBytes = 0
    }
    process.env.OFFGRID_ENGINE_ROOTS = activeRoots().join(path.delimiter)
    publish()
    return status()
  }

  function check(): Promise<EngineUpdateStatus> {
    running ??= runCheck().finally(() => {
      running = null
    })
    return running
  }

  async function add(
    id: string,
    percent: (done: number) => void = () => {},
    /** Told when this engine waits for another engine download to finish first. */
    waiting: () => void = () => {}
  ): Promise<void> {
    if (!platform) throw new Error('This computer gets no engines from the engine store.')
    // One install at a time: a background check already running finishes first.
    if (running) waiting()
    await running?.catch(() => undefined)
    const job = (async () => {
      const index = await fetchIndex()
      const nvidia = deps.hasNvidiaGpu() && Boolean(deps.packBin())
      const release = index
        ? enginesToInstall(
            index,
            installedVersions(),
            deps.appVersion(),
            { nvidia },
            deps.shippedLlama,
            id
          ).find((engine) => engine.id === id)
        : undefined
      if (!release) {
        if (id in installedVersions()) return status()
        throw new Error('The engine store has no such engine for this app.')
      }
      downloadedBytes = 0
      totalBytes = release.files.reduce((sum, file) => sum + file.size, 0)
      const before = phase
      phase = 'downloading'
      const reportedTo = notify
      notify = (now) => {
        reportedTo?.(now)
        if (now.totalBytes) percent((100 * now.downloadedBytes) / now.totalBytes)
      }
      try {
        await install(release)
      } finally {
        notify = reportedTo
        downloadedBytes = 0
        totalBytes = 0
        phase = before
      }
      process.env.OFFGRID_ENGINE_ROOTS = activeRoots().join(path.delimiter)
      percent(100)
      publish()
      return status()
    })()
    // A check waiting on this one carries on whether it worked or not; the person hears why it failed.
    running = job
      .catch(() => status())
      .finally(() => {
        running = null
      })
    await job
  }

  function schedule(delay: number): void {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      void check().finally(() => schedule(CHECK_INTERVAL_MS))
    }, delay)
    timer.unref()
  }

  return {
    status,
    activeRoots,
    check,
    add,
    async setEnabled(enabled) {
      deps.setEnabled(enabled)
      if (enabled) return check()
      publish()
      return status()
    },
    onChanged(callback) {
      notify = callback
    },
    start() {
      process.env.OFFGRID_ENGINE_ROOTS = activeRoots().join(path.delimiter)
      if (platform) schedule(FIRST_CHECK_DELAY_MS)
    },
    stop() {
      if (timer) clearTimeout(timer)
      timer = null
    }
  }
}
