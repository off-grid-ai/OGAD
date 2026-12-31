// Engine updates: newer inference engines published to the runtime store between app releases.
//
// The store holds one signed index per platform and every engine file once, named by its SHA-256.
// An engine is a set of files laid out under one bin root (for example `llama/llama-server`, or
// `llama-cuda/llama-server` beside `cuda-runtime/libcudart.so.12`), so the app installs it as its
// own folder and searches it before the CUDA pack and the bundled engines. Engines are programs the
// app runs, so the index must carry a valid signature from the publishing key before any file is
// trusted.
//
// `index-v2.json` lists every engine (llama.cpp, stable-diffusion.cpp, whisper.cpp) for
// macOS, Linux and Windows. Apps before it read `index.json`, which only ever lists the CUDA chat
// engine, because they install whatever their index lists on an NVIDIA machine.
//
// The Linux and Windows indexes also name the current CUDA pack, so a new pack reaches apps the same
// way, without an app release.
//
// Pure: parsing, signature verification and file planning. The download and install live in
// src/main/engine-updates.ts.
import { createPublicKey, verify } from 'node:crypto'
import { parsePerformancePackAsset, type PerformancePackAsset } from './performance-pack'

const ENGINE_STORE_ORIGIN = 'https://runtime.getoffgridai.co'

/** The Ed25519 key that signs every published engine index (SPKI, base64 DER). */
export const ENGINE_SIGNING_PUBLIC_KEY =
  'MCowBQYDK2VwAyEA1hU10iVoH2X3GLlKKCR5WVDkgu2Id3uDHYzU0JMj1Q0='

export type EnginePlatform = 'darwin' | 'linux' | 'win32'

/** Hardware an engine needs before it is worth downloading. */
export type EngineRequirement = 'nvidia'

export interface EngineFile {
  /** Path under the engine's bin root, always with forward slashes. */
  path: string
  sha256: string
  size: number
  /** POSIX permission bits; 0o755 for executables. */
  mode?: number
}

interface EngineLink {
  path: string
  /** Symlink target, relative to the link's own folder (Linux shared-library versions). */
  target: string
}

export interface EngineRelease {
  /** Stable engine id, e.g. `llama-cuda`. */
  id: string
  /** Upstream build, e.g. `b11551`. */
  version: string
  /** The oldest app version that can run this engine. */
  minAppVersion?: string
  /** Hardware the engine needs; machines without it skip the engine. */
  requires?: EngineRequirement
  /** Hardware with a better engine of its own in this index; machines that run that one skip this. */
  skipOn?: EngineRequirement
  /** Installed only when a person asks for what it runs (MLX on a Mac); once installed, it updates like the rest. */
  onDemand?: boolean
  /** The executable used to check the engine starts, relative to the bin root. */
  smokeTest: string
  files: EngineFile[]
  links?: EngineLink[]
}

export interface EngineIndex {
  schemaVersion: 1
  platform: EnginePlatform
  engines: EngineRelease[]
  /** The CUDA pack for this app (Linux and Windows only). */
  performancePack?: PerformancePackAsset
}

type EngineUpdatePhase =
  | 'unsupported'
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'installing'
  | 'up-to-date'
  | 'failed'

export interface EngineUpdateStatus {
  enabled: boolean
  phase: EngineUpdatePhase
  /** Installed engine versions by id. */
  installed: Record<string, string>
  downloadedBytes: number
  totalBytes: number
  lastCheckedAt?: number
  error?: string
}

/** MLX, which runs models saved in Apple's MLX format and is added on request. */
export interface MlxEngineStatus {
  state: 'missing' | 'installing' | 'installed'
  /** While installing: the engine folder downloading first (when there is none), then MLX itself. */
  step?: 'engine' | 'mlx'
  /** How far that step is, 0 to 100. */
  percent?: number
  /** The engine folder waits for other engine downloads to finish before its own starts. */
  waiting?: boolean
  /** Why the last install failed. */
  error?: string
}

const SHA256 = /^[a-f0-9]{64}$/
const SAFE_SEGMENT = /^[A-Za-z0-9._+-]+$/
const SAFE_VERSION = /^[A-Za-z0-9._-]{1,64}$/
const MAX_FILE_BYTES = 4 * 1024 ** 3

/** A relative path that stays inside the engine folder on every platform. */
function safeEnginePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 300) return false
  const segments = value.split('/')
  return segments.every(
    (segment) => SAFE_SEGMENT.test(segment) && segment !== '.' && segment !== '..'
  )
}

export function engineIndexUrl(platform: EnginePlatform): string {
  return `${ENGINE_STORE_ORIGIN}/desktop/engines/${platform}/index-v2.json`
}

/** Whether a release needs an NVIDIA GPU. The CUDA engines published before `requires` existed
 *  carry only their `-cuda` id. */
export function engineNeedsNvidia(release: EngineRelease): boolean {
  return release.requires === 'nvidia' || release.id.endsWith('-cuda')
}

export function engineFileUrl(sha256: string): string {
  return `${ENGINE_STORE_ORIGIN}/desktop/engines/files/${sha256}`
}

/** True only when `signature` (base64) is the publishing key's Ed25519 signature of `body`. */
export function verifyEngineIndexSignature(
  body: Uint8Array,
  signature: string,
  publicKey = ENGINE_SIGNING_PUBLIC_KEY
): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki'
    })
    return verify(null, body, key, Buffer.from(signature.trim(), 'base64'))
  } catch {
    return false
  }
}

function parseFile(value: unknown): EngineFile | null {
  const file = value as Partial<EngineFile> | null
  if (!file || !safeEnginePath(file.path)) return null
  if (typeof file.sha256 !== 'string' || !SHA256.test(file.sha256)) return null
  if (!Number.isSafeInteger(file.size) || (file.size as number) < 0) return null
  if ((file.size as number) > MAX_FILE_BYTES) return null
  if (
    file.mode !== undefined &&
    !(Number.isInteger(file.mode) && file.mode >= 0 && file.mode <= 0o777)
  ) {
    return null
  }
  return {
    path: file.path,
    sha256: file.sha256,
    size: file.size as number,
    ...(file.mode === undefined ? {} : { mode: file.mode })
  }
}

function parseLink(value: unknown): EngineLink | null {
  const link = value as Partial<EngineLink> | null
  if (!link || !safeEnginePath(link.path)) return null
  // A target is a sibling file name, so a link can never point outside the engine folder.
  if (typeof link.target !== 'string' || !SAFE_SEGMENT.test(link.target)) return null
  if (link.target === '.' || link.target === '..') return null
  return { path: link.path, target: link.target }
}

function parseRelease(value: unknown): EngineRelease | null {
  const release = value as Partial<EngineRelease> | null
  if (!release || typeof release.id !== 'string' || !SAFE_SEGMENT.test(release.id)) return null
  if (typeof release.version !== 'string' || !SAFE_VERSION.test(release.version)) return null
  if (release.minAppVersion !== undefined && typeof release.minAppVersion !== 'string') return null
  if (release.requires !== undefined && release.requires !== 'nvidia') return null
  if (release.skipOn !== undefined && release.skipOn !== 'nvidia') return null
  if (release.onDemand !== undefined && typeof release.onDemand !== 'boolean') return null
  if (!safeEnginePath(release.smokeTest)) return null
  if (!Array.isArray(release.files) || release.files.length === 0) return null
  const files = release.files.map(parseFile)
  if (files.some((file) => !file)) return null
  const links = (release.links ?? []).map(parseLink)
  if (links.some((link) => !link)) return null
  const paths = [...files.map((file) => file!.path), ...links.map((link) => link!.path)]
  if (new Set(paths.map((item) => item.toLowerCase())).size !== paths.length) return null
  if (!files.some((file) => file!.path === release.smokeTest)) return null
  return {
    id: release.id,
    version: release.version,
    ...(release.minAppVersion ? { minAppVersion: release.minAppVersion } : {}),
    ...(release.requires ? { requires: release.requires } : {}),
    ...(release.skipOn ? { skipOn: release.skipOn } : {}),
    ...(release.onDemand ? { onDemand: true } : {}),
    smokeTest: release.smokeTest,
    files: files as EngineFile[],
    ...(links.length ? { links: links as EngineLink[] } : {})
  }
}

/** The index for `platform`, or null when it is malformed or for another platform. */
export function parseEngineIndex(
  value: unknown,
  platform: EnginePlatform,
  appVersion?: string
): EngineIndex | null {
  const index = value as (Partial<EngineIndex> & { flooredPack?: unknown }) | null
  if (!index || index.schemaVersion !== 1 || index.platform !== platform) return null
  if (!Array.isArray(index.engines)) return null
  const engines = index.engines.map(parseRelease)
  if (engines.some((engine) => !engine)) return null
  if (new Set(engines.map((engine) => engine!.id)).size !== engines.length) return null
  // A malformed pack entry is dropped, so it never stops the engines themselves from updating.
  // `performancePack` is what 0.0.64 and older read, and they take any pack named there. A pack that needs a
  // newer app is in `flooredPack` with its floor; an app below it keeps the other.
  const floor = (index.flooredPack as { minAppVersion?: unknown } | undefined)?.minAppVersion
  const newEnough =
    appVersion !== undefined && typeof floor === 'string' && appVersionAtLeast(appVersion, floor)
  const performancePack =
    platform === 'darwin'
      ? null
      : ((newEnough ? parsePerformancePackAsset(index.flooredPack, platform) : null) ??
        parsePerformancePackAsset(index.performancePack, platform))
  return {
    schemaVersion: 1,
    platform,
    engines: engines as EngineRelease[],
    ...(performancePack ? { performancePack } : {})
  }
}

function versionParts(version: string): number[] {
  return version
    .replace(/^v/, '')
    .split(/[.-]/)
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0))
}

/** Whether `appVersion` is at least `minimum` (numeric dotted versions; pre-release tags ignored). */
function appVersionAtLeast(appVersion: string, minimum: string): boolean {
  const app = versionParts(appVersion.split('-')[0] ?? appVersion)
  const min = versionParts(minimum.split('-')[0] ?? minimum)
  for (let i = 0; i < Math.max(app.length, min.length); i++) {
    const a = app[i] ?? 0
    const b = min[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

/** The engines this app should install: compatible, runnable on this machine, and not already
 *  installed at that version. A CUDA engine is only worth its download with an NVIDIA GPU and the
 *  CUDA pack it runs beside. An on-demand engine is only updated here once a person has added it;
 *  `asked` names one they are adding now. The build the app came with is skipped, unless another build is
 *  installed over it: then the store is taking that one back. */
export function enginesToInstall(
  index: EngineIndex,
  installed: Record<string, string>,
  appVersion: string,
  machine: { nvidia: boolean },
  shippedPins?: ShippedEnginePins,
  asked?: string
): EngineRelease[] {
  return index.engines.filter(
    (engine) =>
      installed[engine.id] !== engine.version &&
      (!engine.onDemand || engine.id in installed || engine.id === asked) &&
      !downgradesShippedEngine(engine, shippedPins) &&
      (engine.id in installed || !isShippedEngine(engine, shippedPins)) &&
      (!engine.minAppVersion || appVersionAtLeast(appVersion, engine.minAppVersion)) &&
      (machine.nvidia ? engine.skipOn !== 'nvidia' : !engineNeedsNvidia(engine))
  )
}

/** How new an engine is, as numbers compared left to right: a llama.cpp build and which of our fork's builds of it
 *  (b13741-ogai1), a stable-diffusion.cpp build (master-1350-f8259ea) or a whisper.cpp version (v1.9.5). */
export function engineOrder(version: string): number[] | undefined {
  const llama = /^b(\d+)(?:-ogai(\d+))?(?:-|$)/.exec(version)
  if (llama) return [Number(llama[1]), Number(llama[2] ?? 0)]
  const pictures = /^master-(\d+)(?:-|$)/.exec(version)
  if (pictures) return [Number(pictures[1])]
  const numbered = /^v(\d+(?:\.\d+)*)$/.exec(version)
  return numbered ? numbered[1]!.split('.').map(Number) : undefined
}

/** Below 0 when engine order `a` is older than `b`, above 0 when it is newer. */
export function compareEngineOrder(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference) return difference
  }
  return 0
}

/** The build of each engine this app ships, by pin. Every llama engine is made from the fork build, except the
 *  OpenVINO (Intel NPU) one, which is a stock build with a pin of its own. */
export type ShippedEnginePins = {
  llama: string
  openvino?: string
  sd?: string
  whisper?: string
}

/** The pin of the engine this app ships under `engineId`, which is also its folder's name. */
export function shippedPinFor(
  engineId: string,
  pins: ShippedEnginePins | undefined
): string | undefined {
  if (engineId === 'llama-openvino') return pins?.openvino
  const family = engineId.split('-')[0]
  return family === 'llama' || family === 'sd' || family === 'whisper' ? pins?.[family] : undefined
}

/** Whether a store engine would take the place of a newer one this app ships. An updated engine is searched first, so
 *  installing or keeping it would run it ahead of the app's own. Two cases: an older build, or a stock ggml-org
 *  llama.cpp over our fork (bNNNN-ogaiN), whatever its number: stock llama.cpp reaches users only through a fork
 *  release. Each engine is compared with its own pin. */
export function downgradesShippedEngine(
  release: Pick<EngineRelease, 'id' | 'version'>,
  pins: ShippedEnginePins | undefined
): boolean {
  const shipped = shippedPinFor(release.id, pins)
  const [store, own] = [engineOrder(release.version), shipped && engineOrder(shipped)]
  if (!shipped || !store || !own) return false
  return (
    compareEngineOrder(store, own) < 0 || (isForkBuild(shipped) && !isForkBuild(release.version))
  )
}

/** Whether a store engine is the very build this app came with. The NVIDIA builds share a pin with the app's own engine,
 *  but come in a download of their own, so they never count. */
function isShippedEngine(engine: EngineRelease, pins: ShippedEnginePins | undefined): boolean {
  return !engineNeedsNvidia(engine) && engine.version === shippedPinFor(engine.id, pins)
}

/** Whether a llama.cpp release or pin name is one of our fork's builds: b13741-ogai1. */
function isForkBuild(version: string): boolean {
  return /-ogai\d+$/.test(version)
}

/** Folder name for one installed engine release. */
export function engineFolderName(platform: EnginePlatform, release: EngineRelease): string {
  return `${platform}-${release.id}-${release.version}`
}
