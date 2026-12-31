import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { NVIDIA_DRIVER_FLOORS, nvidiaDriverMeets } from '@offgrid/models'
import { engineCards } from 'ogai-e'
import {
  parsePerformancePackAsset,
  type PerformancePackAsset,
  type PerformancePackManifest,
  type PerformancePackStatus
} from '../shared/performance-pack'
import {
  createDownloadRetry,
  downloadFailureMessage,
  isTransientDownloadError,
  waitUnlessAborted
} from './models/download-error'
import { dataDir, resourceFile } from './runtime-env'
import {
  cachedNvidiaDriverVersion,
  hasLinuxNvidiaDriver,
  hasWindowsNvidiaDriver
} from './nvidia-driver'

const execFileAsync = promisify(execFile)
/** A download that receives nothing for this long pauses, so the user can resume it. */
const STALL_MS = 60_000
/** Room left on the drive after the install, so the pack never fills it. */
const SPACE_MARGIN_BYTES = 1024 ** 3
let controller: AbortController | null = null
let task: Promise<void> | null = null
let phase: PerformancePackStatus['phase'] | null = null
let downloadedBytes = 0
let errorMessage: string | undefined
let waitingMessage: string | undefined
let installedDevice: string | undefined
let notify: ((status: PerformancePackStatus) => void) | undefined

class StalledDownload extends Error {
  constructor() {
    super('The download stalled. Resume it to continue.')
  }
}

// The signed engine index names the current pack; the engine updater hands it here and it is kept in
// LIVE_FILE. Without one, the pack built into this app release is used.
const LIVE_FILE = 'live.json'

function liveFile(): string {
  return path.join(dataDir(), 'performance-packs', LIVE_FILE)
}

function packPlatform(): 'win32' | 'linux' | null {
  // The pack carries x64 engines only.
  if (process.arch !== 'x64') return null
  return process.platform === 'win32' || process.platform === 'linux' ? process.platform : null
}

function liveAsset(): PerformancePackAsset | null {
  const platform = packPlatform()
  if (!platform) return null
  try {
    return parsePerformancePackAsset(JSON.parse(fs.readFileSync(liveFile(), 'utf8')), platform)
  } catch {
    return null
  }
}

function bundledAsset(): PerformancePackAsset | null {
  const platform = packPlatform()
  const manifestPath = resourceFile('performance-packs.json')
  if (!platform || !manifestPath) return null
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Omit<
      PerformancePackManifest,
      'schemaVersion'
    > & { schemaVersion?: number }
    if (manifest.schemaVersion !== 1) return null
    return parsePerformancePackAsset(manifest.cuda[platform], platform)
  } catch {
    return null
  }
}

function manifestAsset(): PerformancePackAsset | null {
  return liveAsset() ?? bundledAsset()
}

function hasNvidiaDriver(): boolean {
  return process.platform === 'win32'
    ? hasWindowsNvidiaDriver()
    : process.platform === 'linux' && hasLinuxNvidiaDriver()
}

function minDriver(asset: PerformancePackAsset): string {
  return asset.minDriver ?? NVIDIA_DRIVER_FLOORS.cuda12[process.platform as 'win32' | 'linux']
}

/** A known driver below the pack's floor. An unreadable version is not held against the user. */
function driverTooOld(asset: PerformancePackAsset): string | null {
  const driver = cachedNvidiaDriverVersion()
  if (!driver || driver === 'unknown') return null
  return nvidiaDriverMeets(driver, minDriver(asset)) ? null : driver
}

/**
 * Where packs live, newest location first. Windows installs go under Local AppData: Roaming
 * AppData syncs with roaming profiles, and a 7 GB pack would sync at every sign-in. A pack already
 * installed in the older location is still found.
 */
function packParents(): string[] {
  const legacy = path.join(dataDir(), 'performance-packs')
  const local =
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Off Grid AI Desktop', 'performance-packs')
      : null
  return local && local !== legacy ? [local, legacy] : [legacy]
}

function packName(asset: PerformancePackAsset): string {
  return `cuda-${asset.version}-${asset.sha256.slice(0, 12)}`
}

function installedBin(asset: PerformancePackAsset): string | null {
  for (const parent of packParents()) {
    const root = path.join(parent, packName(asset))
    try {
      if (
        fs.readFileSync(path.join(root, 'verified.sha256'), 'utf8').trim() !==
        asset.sha256.toLowerCase()
      )
        continue
      const bin = path.join(root, 'bin')
      if (fs.statSync(bin).isDirectory()) return bin
    } catch {
      // Not installed here.
    }
  }
  return null
}

/** A verified pack older than the current one, which keeps working until the current one is in. */
function previousPack(): { bin: string; version: string } | null {
  for (const parent of packParents()) {
    let entries: string[]
    try {
      entries = fs.readdirSync(parent)
    } catch {
      continue
    }
    // Newest version first, by number (12.10 after 12.9); a hash in either case names a pack.
    const packs = entries
      .filter((name) => /^cuda-.+-[a-f0-9]{12}$/i.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const entry of packs) {
      const root = path.join(parent, entry)
      const bin = path.join(root, 'bin')
      if (fs.existsSync(path.join(root, 'verified.sha256')) && fs.existsSync(bin)) {
        return { bin, version: entry.slice('cuda-'.length, -13) }
      }
    }
  }
  return null
}

function activeBin(asset: PerformancePackAsset | null): string | null {
  // A pack folder left on a machine the pack has no engines for (arm64, macOS) is never used.
  if (!packPlatform()) return null
  return (asset && installedBin(asset)) ?? previousPack()?.bin ?? null
}

/** The active pack's binary root, including before environment activation. */
export function installedPerformancePackBin(): string | null {
  return activeBin(manifestAsset())
}

const KEV = 'kev-runtime'

/** Folders that may hold the Python that Kev models run on, besides the active pack: what an older pack left here when
 *  a newer one came without it, and a pack that is still waiting to be removed. */
export function keptKevRuntimes(): string[] {
  if (!packPlatform()) return []
  return packParents().flatMap((parent) => {
    const packs = fs.existsSync(parent)
      ? fs
          .readdirSync(parent)
          .filter((name) => fs.existsSync(path.join(parent, name, 'verified.sha256')))
          .map((name) => path.join(parent, name, 'bin', KEV))
      : []
    return [path.join(parent, KEV), ...packs]
  })
}

/** Kev's Python is 7 GB, and a newer pack may come without it: it moves out of a pack before that is removed. */
function keepKevRuntime(parent: string, pack: string, activeBin: string | null): void {
  const from = path.join(pack, 'bin', KEV)
  if (!fs.existsSync(path.join(pack, 'verified.sha256')) || !fs.existsSync(from)) return
  if (activeBin && fs.existsSync(path.join(activeBin, KEV))) return
  if (packParents().some((place) => fs.existsSync(path.join(place, KEV)))) return
  fs.renameSync(from, path.join(parent, KEV))
}

/** Delete packs other than the active one and the current one's unfinished download. Runs before any
 *  engine starts, so no file in them is in use. */
function pruneOldPacks(asset: PerformancePackAsset | null, bin: string | null): void {
  const keep = [bin ? path.basename(path.dirname(bin)) : null, asset ? packName(asset) : null]
  for (const parent of packParents()) {
    let entries: string[]
    try {
      entries = fs.readdirSync(parent)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (
        !entry.startsWith('cuda-') ||
        keep.some((name) => name && (entry === name || entry.startsWith(`${name}.`)))
      )
        continue
      try {
        const target = path.join(parent, entry)
        // When it can't be moved, the pack stays for another try.
        keepKevRuntime(parent, target, bin)
        // The marker goes first, so a folder a locked file keeps half-deleted is never used again.
        // An unfinished download (`.tar.gz.part`) is a file and has no marker.
        if (fs.lstatSync(target).isDirectory())
          fs.rmSync(path.join(target, 'verified.sha256'), { force: true })
        fs.rmSync(target, { recursive: true, force: true })
      } catch (error) {
        console.warn('[performance-pack] could not remove', entry, error)
      }
    }
  }
}

/** Run once during main-process setup and after installation. */
export function activateInstalledPerformancePack(): void {
  const asset = manifestAsset()
  const bin = activeBin(asset)
  if (bin) process.env.OFFGRID_PERFORMANCE_PACK_BIN = bin
  else delete process.env.OFFGRID_PERFORMANCE_PACK_BIN
  if (task === null) pruneOldPacks(asset, bin)
}

/**
 * Record the pack the signed engine index names. A machine that already has an older pack gets the
 * new one in the background and keeps the old one until it is in; a machine without one still
 * chooses to download it.
 */
export function offerPerformancePack(asset: PerformancePackAsset): void {
  if (!packPlatform()) return
  if (liveAsset()?.sha256 !== asset.sha256) {
    fs.mkdirSync(path.dirname(liveFile()), { recursive: true })
    const file = liveFile()
    fs.writeFileSync(`${file}.partial`, `${JSON.stringify(asset, null, 2)}\n`)
    fs.renameSync(`${file}.partial`, file)
    publish()
  }
  if (!installedBin(asset) && previousPack() && hasNvidiaDriver() && !driverTooOld(asset))
    startPerformancePack()
}

function freeBytes(dir: string): number | null {
  try {
    const stat = fs.statfsSync(dir)
    return Number(stat.bavail) * Number(stat.bsize)
  } catch {
    return null
  }
}

/** Space the rest of the download, the extracted files and a margin need. */
function neededBytes(asset: PerformancePackAsset, archive: string): number {
  const partial = fs.existsSync(archive) ? Math.min(fs.statSync(archive).size, asset.bytes) : 0
  return asset.bytes - partial + (asset.extractedBytes ?? asset.bytes * 2) + SPACE_MARGIN_BYTES
}

function newInstallTarget(asset: PerformancePackAsset): {
  parent: string
  root: string
  archive: string
} {
  const parent = packParents()[0]!
  const root = path.join(parent, packName(asset))
  return { parent, root, archive: `${root}.tar.gz.part` }
}

/** The nearest existing folder, for a free-space reading before the pack folder exists. */
function existingAncestor(dir: string): string {
  let current = dir
  while (!fs.existsSync(current) && path.dirname(current) !== current)
    current = path.dirname(current)
  return current
}

export function performancePackStatus(): PerformancePackStatus {
  const asset = manifestAsset()
  if (!asset) return { phase: 'unavailable', bytes: 0, downloadedBytes: 0 }
  if (!hasNvidiaDriver()) return { phase: 'not-needed', bytes: 0, downloadedBytes: 0 }
  const driver = cachedNvidiaDriverVersion() ?? undefined
  if (installedBin(asset)) {
    return {
      phase: 'installed',
      bytes: asset.bytes,
      downloadedBytes: asset.bytes,
      version: asset.version,
      ...(installedDevice ? { device: installedDevice } : {}),
      ...(driver ? { driver } : {})
    }
  }
  // The newer pack downloads in the background while the older one keeps CUDA running.
  const previous = previousPack()
  if (previous)
    return {
      phase: 'installed',
      bytes: 0,
      downloadedBytes: 0,
      version: previous.version,
      ...(driver ? { driver } : {})
    }
  const tooOld = driverTooOld(asset)
  if (tooOld) {
    return {
      phase: 'driver-too-old',
      bytes: asset.bytes,
      downloadedBytes: 0,
      version: asset.version,
      driver: tooOld,
      minDriver: minDriver(asset)
    }
  }
  const target = newInstallTarget(asset)
  const free = freeBytes(existingAncestor(target.parent))
  // After a restart, a part already on disk shows as a paused download, not a fresh one.
  const onDisk =
    phase === null && fs.existsSync(target.archive)
      ? Math.min(fs.statSync(target.archive).size, asset.bytes)
      : 0
  return {
    phase: phase ?? (onDisk > 0 ? 'paused' : 'available'),
    bytes: asset.bytes,
    downloadedBytes: phase === null ? onDisk : downloadedBytes,
    version: asset.version,
    needBytes: neededBytes(asset, target.archive),
    ...(free === null ? {} : { freeBytes: free }),
    ...(driver ? { driver } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
    ...(waitingMessage ? { waiting: waitingMessage } : {})
  }
}

function publish(): void {
  notify?.(performancePackStatus())
}

function setPhase(next: PerformancePackStatus['phase']): void {
  phase = next
  publish()
}

export function onPerformancePackChanged(callback: (status: PerformancePackStatus) => void): void {
  notify = callback
}

const installedListeners = new Set<() => void>()

/** Called once a pack is installed and active. The owners of the engines that use it (voice,
 *  search, best settings) refresh from here; this module does not know them. */
export function onPerformancePackInstalled(listener: () => void): () => void {
  installedListeners.add(listener)
  return () => installedListeners.delete(listener)
}

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** One read of the response body, or a stall error when nothing arrives for STALL_MS. */
async function readWithStall<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StalledDownload()), STALL_MS)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Times a resume is asked again when the server sends the whole file instead of the rest. */
const RANGE_RETRIES = 3

/** Write one response body to the archive, dropping the first `skip` bytes (already on disk). */
async function receive(
  asset: PerformancePackAsset,
  archive: string,
  response: Response,
  from: { append: boolean; skip: number },
  signal: AbortSignal
): Promise<void> {
  const stream = fs.createWriteStream(archive, { flags: from.append ? 'a' : 'w' })
  let toSkip = from.skip
  let lastProgressPublishedAt = Date.now()
  try {
    const reader = response.body!.getReader()
    for (;;) {
      const { done, value } = await readWithStall(reader.read())
      if (done) break
      if (signal.aborted) throw signal.reason
      let chunk = value
      if (toSkip > 0) {
        const dropped = Math.min(toSkip, chunk.byteLength)
        toSkip -= dropped
        chunk = chunk.subarray(dropped)
        if (chunk.byteLength === 0) continue
      }
      if (!stream.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          stream.once('drain', resolve)
          stream.once('error', reject)
        })
      }
      downloadedBytes += chunk.byteLength
      if (downloadedBytes > asset.bytes) throw new Error('The download is larger than expected.')
      const now = Date.now()
      if (now - lastProgressPublishedAt >= 250 || downloadedBytes === asset.bytes) {
        publish()
        lastProgressPublishedAt = now
      }
    }
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject)
      stream.end(resolve)
    })
  } catch (error) {
    // Whatever arrived stays on disk, so the next attempt resumes from it.
    await new Promise<void>((resolve) => {
      stream.once('error', () => resolve())
      stream.end(() => resolve())
    })
    throw error
  }
}

/** What a response holds: the rest of the file, the whole file, a fresh start, or a wrong range. */
function resumeAnswer(
  response: Response,
  existing: number,
  asset: PerformancePackAsset
): 'resumed' | 'whole' | 'fresh' | 'invalid' {
  if (existing === 0) return 'fresh'
  if (response.status === 206)
    return response.headers.get('content-range')?.startsWith(`bytes ${existing}-`)
      ? 'resumed'
      : 'invalid'
  return Number(response.headers.get('content-length')) === asset.bytes ? 'whole' : 'invalid'
}

/**
 * Download the rest of the archive. A complete archive is left as it is.
 *
 * Bytes already on disk are never thrown away by a resume. A CDN cache miss can answer a Range
 * request with the whole file (200): that request is asked again, and if the server keeps doing it,
 * the part already on disk is read past instead of overwritten. A connection that drops or stalls
 * waits and resumes on its own, by the rule every model download follows, so a 7 GB download does
 * not wait for a click at 92%.
 */
async function download(
  asset: PerformancePackAsset,
  archive: string,
  signal: AbortSignal
): Promise<void> {
  let refused416 = false
  let wholeFileAnswers = 0
  const { net } = await import('electron')
  const retry = createDownloadRetry(() => net.isOnline())
  for (;;) {
    let existing = fs.existsSync(archive) ? fs.statSync(archive).size : 0
    if (existing > asset.bytes) {
      fs.rmSync(archive, { force: true })
      existing = 0
    }
    downloadedBytes = existing
    if (existing === asset.bytes) return
    const before = existing
    try {
      const response = await fetch(asset.url, {
        signal,
        headers: existing > 0 ? { Range: `bytes=${existing}-` } : undefined
      })
      // 416: the server has nothing past what is on disk. Start over once.
      if (response.status === 416) {
        await response.body?.cancel()
        if (refused416) throw new Error('The download could not be resumed. Try again.')
        refused416 = true
        fs.rmSync(archive, { force: true })
        continue
      }
      if (!response.ok || !response.body) {
        // A busy server is worth waiting out; any other answer is final.
        const busy = new Error(`HTTP ${response.status} for the NVIDIA download`)
        throw isTransientDownloadError(busy)
          ? busy
          : new Error(`The download failed (HTTP ${response.status}). Try again.`)
      }
      const answer = resumeAnswer(response, existing, asset)
      if (answer === 'invalid') {
        await response.body.cancel()
        throw new Error('The server returned an invalid resume range.')
      }
      // The whole file instead of the rest: ask again, then read past the part on disk.
      if (answer === 'whole' && ++wholeFileAnswers <= RANGE_RETRIES) {
        await response.body.cancel()
        continue
      }
      waitingMessage = undefined
      publish()
      const skip = answer === 'whole' ? existing : 0
      await receive(asset, archive, response, { append: existing > 0, skip }, signal)
      return
    } catch (error) {
      if (signal.aborted || !(error instanceof StalledDownload || isTransientDownloadError(error)))
        throw error
      if (downloadedBytes > before) retry.progressed()
      const wait = retry.next(error)
      if (!wait) throw error
      waitingMessage = wait.waiting
      publish()
      await waitUnlessAborted(wait.delayMs, signal)
    }
  }
}

/** Windows ships bsdtar in System32; a GNU tar earlier on PATH (Git for Windows) reads "C:\…" as
 *  a remote host. */
function tarCommand(): string {
  if (process.platform !== 'win32') return 'tar'
  const system = path.join(
    process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows',
    'System32',
    'tar.exe'
  )
  return fs.existsSync(system) ? system : 'tar'
}

/** Proof that the pack's CUDA engine starts on this GPU: the device it reports, or null. */
async function smokeTest(bin: string): Promise<string | null> {
  const server = path.join(
    bin,
    'llama-cuda',
    process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  )
  const [card] = (await engineCards(server, 'llama', 'cuda')).cards
  return card ? card.name || 'NVIDIA GPU' : null
}

async function fetchPack(asset: PerformancePackAsset, signal: AbortSignal): Promise<void> {
  const { parent, root, archive } = newInstallTarget(asset)
  fs.mkdirSync(parent, { recursive: true })
  const free = freeBytes(parent)
  const need = neededBytes(asset, archive)
  if (free !== null && free < need) {
    const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1)
    throw new Error(`Needs ${gb(need)} GB free on this drive; it has ${gb(free)} GB.`)
  }
  await download(asset, archive, signal)
  // Pause stops the check, the unpack and the install too, not only the download.
  signal.throwIfAborted()

  setPhase('verifying')
  if (
    fs.statSync(archive).size !== asset.bytes ||
    (await digest(archive)) !== asset.sha256.toLowerCase()
  ) {
    fs.rmSync(archive, { force: true })
    downloadedBytes = 0
    throw new Error('The download was damaged. Download it again.')
  }

  signal.throwIfAborted()
  setPhase('installing')
  const staging = `${root}.staging`
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true })
  try {
    // No timeout: 7 GB extracts slowly on some disks. The verified archive stays until the install
    // succeeds, so a retry installs again without downloading again.
    try {
      await execFileAsync(tarCommand(), ['--no-same-owner', '-xzf', archive, '-C', staging], {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        signal
      })
    } catch {
      signal.throwIfAborted()
      throw new Error('Could not install the files. Try again.')
    }
    const bin = path.join(staging, 'bin')
    const server = path.join(
      bin,
      'llama-cuda',
      process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
    )
    if (!fs.statSync(bin).isDirectory() || !fs.statSync(server).isFile()) {
      throw new Error('The performance pack is missing its CUDA chat engine.')
    }
    if (
      process.platform === 'linux' &&
      (!fs.existsSync(path.join(bin, 'onnx-cuda', 'libcublasLt.so.13')) ||
        !fs.existsSync(path.join(bin, 'onnx-cuda', 'libcudnn.so.9')))
    ) {
      throw new Error('The performance pack is missing its CUDA speech libraries.')
    }

    signal.throwIfAborted()
    setPhase('testing')
    const device = await smokeTest(bin)
    if (!device)
      throw new Error(
        'The GPU did not start with these files. Update your NVIDIA driver, then try again.'
      )

    signal.throwIfAborted()
    fs.writeFileSync(path.join(staging, 'verified.sha256'), `${asset.sha256.toLowerCase()}\n`)
    fs.rmSync(root, { recursive: true, force: true })
    fs.renameSync(staging, root)
    fs.rmSync(archive, { force: true })
    installedDevice = device
    activateInstalledPerformancePack()
    // Engines read the pack at their next spawn; their owners refresh onto it. No app restart.
    for (const listener of installedListeners) listener()
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

export function startPerformancePack(): PerformancePackStatus {
  const asset = manifestAsset()
  if (!asset || !hasNvidiaDriver() || installedBin(asset) || driverTooOld(asset))
    return performancePackStatus()
  if (task !== null) return performancePackStatus()
  phase = 'downloading'
  errorMessage = undefined
  controller = new AbortController()
  const signal = controller.signal
  publish()
  task = fetchPack(asset, signal)
    .then(() => {
      phase = 'installed'
    })
    .catch((error: unknown) => {
      if (signal.aborted) phase = 'paused'
      else if (error instanceof StalledDownload) {
        phase = 'paused'
        errorMessage = error.message
      } else {
        phase = 'failed'
        errorMessage = downloadFailureMessage(error)
      }
    })
    .finally(() => {
      controller = null
      task = null
      waitingMessage = undefined
      publish()
    })
  return performancePackStatus()
}

export function pausePerformancePack(): PerformancePackStatus {
  controller?.abort(new Error('Download paused'))
  return performancePackStatus()
}
