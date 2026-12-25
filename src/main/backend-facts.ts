import fs from 'node:fs'
import path from 'node:path'
import {
  BACKEND_MODALITIES,
  NVIDIA_DRIVER_FLOORS,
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
import { binRoots, exe } from './runtime-env'
import { gpuDeviceAvailable, sdDeviceAvailable } from './llm/gpu-device-probe'
import { performancePackStatus, installedPerformancePackBin } from './performance-pack'
import { getBackendPreference } from './backend-preferences'
import { cachedProbe, demoted } from './backend-facts-cache'
import {
  cachedNvidiaDriverVersion,
  hasLinuxNvidiaDriver,
  hasWindowsNvidiaDriver
} from './nvidia-driver'
import { onnxCudaVerified } from './onnx-host/onnx-cuda-verified'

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
    if (platform === 'darwin' && (!binaryName || binaryName === 'whisper-server')) {
      folders.push(['whisper-server', 'metal'])
    }
  }
  const names = binaryName
    ? [binaryName]
    : llama
      ? ['llama-server']
      : modality === 'image'
        ? ['sd-server', 'sd-cli']
        : modality === 'video'
          ? ['sd-cli']
          : ['whisper-cli', 'whisper-server']
  const candidates: EngineCandidate[] = []
  const driver = nvidiaDriverVersion()
  for (const [folder, backend] of folders) {
    for (const root of binRoots()) {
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
  if (modality === 'image' || modality === 'video') {
    // The CUDA builds are already checked against the NVIDIA driver.
    return Promise.all(
      candidates.map(async (candidate) =>
        !candidate.usable ||
        candidate.backend !== 'vulkan' ||
        (await cachedProbe(candidate.id, () =>
          sdDeviceAvailable(candidate.id, 'Vulkan', process.platform)
        ))
          ? candidate
          : { ...candidate, usable: false, reason: { code: 'no-device' as const } }
      )
    )
  }
  if (!['llm', 'grounding', 'decision'].includes(modality)) return candidates
  return Promise.all(
    candidates.map(async (candidate) => {
      if (!candidate.usable || candidate.backend === 'cpu') return candidate
      const available = await cachedProbe(candidate.id, () =>
        gpuDeviceAvailable(
          candidate.id,
          candidate.backend === 'cuda' ? 'CUDA' : 'Vulkan',
          process.platform
        )
      )
      // With the NVIDIA driver present, a CUDA build that will not list a device failed itself: say so.
      const driverPresent = candidate.backend === 'cuda' && hasNvidiaDriver(process.platform)
      return available
        ? candidate
        : {
            ...candidate,
            usable: false,
            reason: { code: driverPresent ? ('probe-failed' as const) : ('no-device' as const) }
          }
    })
  )
}

/** Availability checks only inspect installed files; launches use nativeLadder. */
export function nativeBinaryInstalled(modality: BackendModality, binaryName: string): boolean {
  return scanEngineCandidates(modality, binaryName).length > 0
}

function runtimeFacts(): BackendFacts {
  const status = performancePackStatus()
  const packBin = installedPerformancePackBin()
  const installed = packBin !== null
  const driver = nvidiaDriverVersion()
  const floor = NVIDIA_DRIVER_FLOORS.cuda13.linux
  const libraries = !!packBin && fs.existsSync(path.join(packBin, 'onnx-cuda', 'libcublasLt.so.13'))
  const onnxCuda: BackendFacts['onnxCuda'] =
    process.platform === 'win32'
      ? onnxCudaVerified()
      : process.platform === 'linux'
        ? !installed || !libraries
          ? { usable: false, reason: { code: 'needs-pack' } }
          : !nvidiaDriverMeets(driver, floor)
            ? {
                usable: false,
                reason: { code: 'driver-too-old', have: driver ?? 'unknown', need: floor }
              }
            : { usable: true }
        : { usable: false, reason: { code: 'no-device' } }
  return {
    platform: process.platform,
    arch: process.arch,
    engines: {},
    nvidiaDriver: driver,
    pack: { offered: status.phase !== 'unavailable' && status.phase !== 'not-needed', installed },
    onnxCuda,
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
