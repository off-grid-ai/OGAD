import fs from 'node:fs'
import path from 'node:path'
import {
  BACKEND_MODALITIES,
  INTEL_NPU_DRIVER_FLOOR,
  NVIDIA_DRIVER_FLOORS,
  compareDriverVersions,
  backendChoicesFor,
  backendLadder,
  nvidiaDriverMeets,
  type BackendFacts,
  type BackendReason,
  type BackendModality,
  type BackendChoice,
  type EngineCandidate,
  type NativeBackend,
  type OnnxDevice
} from '@offgrid/models'
import { engineCards, onnxChipsHere } from 'ogai-e'
import { binRoots, exe, ogaiEngineDir } from './runtime-env'
import { performancePackStatus, installedPerformancePackBin } from './performance-pack'
import { getBackendPreference } from './backend-preferences'
import { cachedProbe, demoted } from './backend-facts-cache'
import {
  cachedNvidiaDriverVersion,
  hasLinuxNvidiaDriver,
  hasWindowsNvidiaDriver
} from './nvidia-driver'
import { cachedIntelNpuDriverVersion } from './intel-npu-driver'

/** The installed NVIDIA driver version, as last read (nvidia-driver.ts). */
export function nvidiaDriverVersion(): string | null {
  return cachedNvidiaDriverVersion()
}

function hasLinuxGpuDevice(): boolean {
  if (hasLinuxNvidiaDriver()) return true
  try {
    return fs.readdirSync('/dev/dri').some((name) => name.startsWith('renderD'))
  } catch {
    return false
  }
}

/** Scan paths here; ordering and fallback belong to the shared policy. */
function scanEngineCandidates(modality: BackendModality, binaryName?: string): EngineCandidate[] {
  if (modality === 'tts' || modality === 'embeddings') return []
  const platform = process.platform
  const native = platform === 'darwin' ? 'metal' : 'vulkan'
  const llama = ['llm', 'grounding', 'decision'].includes(modality)
  const folders: [string, NativeBackend][] = []
  if (llama) {
    if (platform === 'win32' || platform === 'linux') folders.push(['llama-cuda', 'cuda'])
    // The OpenVINO build of llama.cpp, run on the Intel NPU. The router keeps the GPU first (DEVICE_ORDER).
    if (platform === 'win32') folders.push(['llama-openvino', 'intel-npu'])
    folders.push(['llama', native], ['llama-cpu', 'cpu'], ['', native])
  } else if (modality === 'image' || modality === 'video') {
    // Video runs on the image engine (stable-diffusion.cpp's sd-cli).
    folders.push(['sd-cuda', 'cuda'], ['sd', native], ['sd-cpu', 'cpu'])
  } else {
    folders.push(
      ['whisper-cuda', 'cuda'],
      ['whisper', platform === 'win32' ? 'cuda' : native],
      ['whisper-vulkan', 'vulkan'],
      ['whisper-cpu', 'cpu']
    )
  }
  const names = binaryName
    ? [binaryName]
    : llama
      ? ['llama-server']
      : modality === 'image' || modality === 'video'
        ? ['sd-server']
        : ['whisper-server']
  // OGAI-E's own engines, the ones that come with the app, then the ones an engine pack brought.
  const ogaiE = ogaiEngineDir()
  const roots = [...(ogaiE ? [path.join(ogaiE, 'bin')] : []), ...binRoots()]
  const candidates: EngineCandidate[] = []
  const driver = nvidiaDriverVersion()
  for (const [folder, backend] of folders) {
    for (const root of roots) {
      for (const name of names) {
        const id = path.resolve(root, folder, exe(name))
        if (!fs.existsSync(id) || candidates.some((candidate) => candidate.id === id)) continue
        let reason: EngineCandidate['reason']
        if (backend === 'cuda') {
          const present =
            platform === 'win32'
              ? hasWindowsNvidiaDriver()
              : platform === 'linux' && hasLinuxNvidiaDriver()
          const floor = NVIDIA_DRIVER_FLOORS.cuda12[platform as 'win32' | 'linux']
          if (!present) reason = { code: 'no-device' }
          else if (driver && floor && !nvidiaDriverMeets(driver, floor))
            reason = { code: 'driver-too-old', have: driver, need: floor }
        }
        if (backend === 'intel-npu') {
          const npuDriver = cachedIntelNpuDriverVersion()
          if (!npuDriver) reason = { code: 'no-device' }
          else if (compareDriverVersions(npuDriver, INTEL_NPU_DRIVER_FLOOR) < 0)
            reason = {
              code: 'driver-too-old',
              have: npuDriver,
              need: INTEL_NPU_DRIVER_FLOOR,
              driver: 'Intel NPU'
            }
        }
        if (
          (modality === 'image' || modality === 'video') &&
          backend === 'vulkan' &&
          platform === 'win32' &&
          !fs.existsSync(
            path.join(
              process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows',
              'System32',
              'vulkan-1.dll'
            )
          )
        )
          reason = { code: 'no-device' }
        if (modality === 'stt' && backend !== 'cpu' && platform === 'linux' && !hasLinuxGpuDevice())
          reason = { code: 'no-device' }
        candidates.push({ id, backend, usable: !reason, ...(reason ? { reason } : {}) })
      }
    }
  }
  return candidates
}

export async function engineCandidates(
  modality: BackendModality,
  binaryName?: string
): Promise<EngineCandidate[]> {
  return probeCandidates(modality, scanEngineCandidates(modality, binaryName))
}

function hasNvidiaDriver(platform: NodeJS.Platform): boolean {
  return platform === 'win32'
    ? hasWindowsNvidiaDriver()
    : platform === 'linux' && hasLinuxNvidiaDriver()
}

async function probeCandidates(
  modality: BackendModality,
  candidates: EngineCandidate[]
): Promise<EngineCandidate[]> {
  if (!['win32', 'linux'].includes(process.platform)) return candidates
  const usesSd = modality === 'image' || modality === 'video'
  if (!usesSd && !['llm', 'grounding', 'decision'].includes(modality)) return candidates
  return Promise.all(
    candidates.map(async (candidate) => {
      // The NPU build is checked by its driver (scanEngineCandidates), not by a Vulkan or CUDA probe.
      if (!candidate.usable || candidate.backend === 'cpu' || candidate.backend === 'intel-npu')
        return candidate
      const { usable } = await cachedProbe(candidate.id, () =>
        engineCards(candidate.id, usesSd ? 'sd' : 'llama', candidate.backend)
      )
      // With the NVIDIA driver present, a CUDA build that will not list a device failed itself: say so.
      const driverPresent = candidate.backend === 'cuda' && hasNvidiaDriver(process.platform)
      return usable
        ? candidate
        : {
            ...candidate,
            usable: false,
            reason: { code: driverPresent ? ('probe-failed' as const) : ('no-device' as const) }
          }
    })
  )
}

/** The memory of the largest card a chat engine lists, in MB, or null when it lists none. */
export async function chatCardMemoryMB(step: NativeStep): Promise<number | null> {
  const { cards } = await cachedProbe(step.path, () =>
    engineCards(step.path, 'llama', step.backend)
  )
  const sizes = cards.flatMap(({ memory }) => (memory ? [memory.totalMB] : []))
  return sizes.length ? Math.max(...sizes) : null
}

/** Availability checks only inspect installed files; launches use nativeLadder. */
export function nativeBinaryInstalled(modality: BackendModality, binaryName: string): boolean {
  return scanEngineCandidates(modality, binaryName).length > 0
}

/** Search and voices on the NVIDIA card: OGAI-E's engine says whether it can, and the driver has to be new enough. */
function onnxCudaFact(
  chips: readonly string[],
  driver: string | null,
  installed: boolean
): BackendFacts['onnxCuda'] {
  if (process.platform !== 'win32' && process.platform !== 'linux')
    return { usable: false, reason: { code: 'no-device' } }
  if (!chips.includes('cuda'))
    return { usable: false, reason: { code: installed ? 'not-installed' : 'needs-pack' } }
  const floors =
    process.platform === 'win32' ? NVIDIA_DRIVER_FLOORS.cuda12 : NVIDIA_DRIVER_FLOORS.cuda13
  const need = floors[process.platform]
  return nvidiaDriverMeets(driver, need)
    ? { usable: true }
    : { usable: false, reason: { code: 'driver-too-old', have: driver ?? 'unknown', need } }
}

const onnxNpuFact = (chips: readonly string[]): BackendFacts['onnxQnn'] =>
  chips.includes('hexagon')
    ? { usable: true }
    : { usable: false, reason: { code: 'not-installed' } }

function runtimeFacts(): BackendFacts {
  const status = performancePackStatus()
  const packBin = installedPerformancePackBin()
  const installed = packBin !== null
  const driver = nvidiaDriverVersion()
  const engines = ogaiEngineDir()
  const onnxChips = engines
    ? onnxChipsHere(engines, packBin ? path.join(packBin, 'onnx-cuda') : undefined)
    : (['cpu'] as const)
  return {
    platform: process.platform,
    arch: process.arch,
    engines: {},
    nvidiaDriver: driver,
    pack: { offered: status.phase !== 'unavailable' && status.phase !== 'not-needed', installed },
    onnxCuda: onnxCudaFact(onnxChips, driver, installed),
    ...(process.platform === 'win32' && process.arch === 'arm64'
      ? { onnxQnn: onnxNpuFact(onnxChips) }
      : {}),
    demoted
  }
}

export async function backendFacts(modality?: BackendModality): Promise<BackendFacts> {
  const facts = runtimeFacts()
  await Promise.all(
    (modality ? [modality] : BACKEND_MODALITIES).map(async (value) => {
      facts.engines[value] = await engineCandidates(value)
    })
  )
  return facts
}

export { clearDemotions, demoteBackend, invalidateBackendFacts } from './backend-facts-cache'
/** One rung of a native engine ladder: the binary, what it was built for, and whether it must run
 *  CPU-only (llama `--device none`, whisper `-ng`, sd `--backend cpu`). */
export interface NativeStep {
  path: string
  backend: NativeBackend
  cpuOnly: boolean
  reason?: BackendReason
}

/** The running backend is not the first step of the ladder a request planned. */
export function runsOffLadder(running: NativeBackend | undefined, ladder: NativeStep[]): boolean {
  const first = ladder[0]
  if (!running || !first) return false
  return (first.cpuOnly ? 'cpu' : first.backend) !== running
}

export async function nativeLadder(
  modality: BackendModality,
  binaryName?: string,
  preference = getBackendPreference(modality),
  /** false: the ladder as planned before any build failed: neither this session's demotions nor a build that failed
   * its start probe with its driver present count, so a CUDA build that will not start reports as "planned CUDA". */
  withDemotion = true
): Promise<NativeStep[]> {
  const facts = runtimeFacts()
  if (!withDemotion) facts.demoted = {}
  const candidates =
    preference === 'cpu'
      ? scanEngineCandidates(modality, binaryName)
      : await engineCandidates(modality, binaryName)
  // The planned view counts a build that failed its own start probe with its driver present (probe-failed) as
  // planned; a chip the probe found missing (no Vulkan device) stays out, so a CPU-only box never reads "planned Vulkan".
  facts.engines[modality] = withDemotion
    ? candidates
    : candidates.map((candidate) =>
        candidate.reason?.code === 'probe-failed'
          ? { id: candidate.id, backend: candidate.backend, usable: true }
          : candidate
      )
  return backendLadder(modality, preference, facts).map((step) => ({
    path: step.engine,
    backend: step.backend as NativeBackend,
    cpuOnly: step.cpuOnly,
    reason: step.reason
  }))
}
export function onnxLadder(modality: 'tts' | 'embeddings'): OnnxDevice[] {
  return backendLadder(modality, getBackendPreference(modality), runtimeFacts()).map(
    (step) => step.engine as OnnxDevice
  )
}
export async function backendChoicesForUi(): Promise<Record<BackendModality, BackendChoice[]>> {
  const facts = await backendFacts()
  return Object.fromEntries(
    BACKEND_MODALITIES.map((modality) => [modality, backendChoicesFor(modality, facts)])
  ) as Record<BackendModality, BackendChoice[]>
}
