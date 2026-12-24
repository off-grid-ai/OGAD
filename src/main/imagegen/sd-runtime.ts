import { execFile } from 'child_process'
import { promisify } from 'util'
import { listedSdGpu } from '../llm/gpu-device-probe'
import { engineSpawnEnv } from '../llm/spawn-env'
import fs from 'fs'
import path from 'path'
import { binRoots, exe } from '../runtime-env'
import { nativeLibraryEnv } from '../native-library-env'
import { nativeLadder, type NativeStep } from '../backend-facts'

/** Build backend used for runtime selection; this does not report the compute device. */
export function imageBackendForRuntime(
  platform: NodeJS.Platform,
  binaryPath: string
): 'Metal' | 'CUDA' | 'Vulkan' | 'CPU' {
  const directory = binaryPath.replace(/\\/g, '/').split('/').at(-2) ?? ''
  if (directory.endsWith('-cuda')) return 'CUDA'
  if (directory.endsWith('-cpu')) return 'CPU'
  return platform === 'darwin' ? 'Metal' : 'Vulkan'
}

const sdGpus = new Map<string, Promise<string | null>>()

/** Where an sd.cpp run went: `CUDA (NVIDIA RTX ...)` from the engine's own device list, else the build alone. */
export async function sdRanOnLabel(
  binaryPath: string,
  platform: NodeJS.Platform = process.platform
): Promise<string> {
  const backend = imageBackendForRuntime(platform, binaryPath)
  if (backend === 'CPU') return 'SD runtime (CPU only)'
  let gpu = sdGpus.get(binaryPath)
  if (!gpu) {
    const binDir = path.dirname(binaryPath)
    gpu = execFileAsync(binaryPath, ['--list-devices'], {
      timeout: 30_000,
      maxBuffer: 512 * 1024,
      env: { ...process.env, ...engineSpawnEnv({ platform, binDir, currentEnv: process.env }) }
    }).then(
      ({ stdout, stderr }) => listedSdGpu(`${stdout}\n${stderr}`, backend),
      () => null
    )
    sdGpus.set(binaryPath, gpu)
  }
  const name = await gpu
  return name ? `${backend} (${name})` : `SD runtime (${backend} build; device unknown)`
}

export async function findSdBinaries(name: 'sd-cli' | 'sd-server'): Promise<NativeStep[]> {
  const steps = await nativeLadder('image', name)
  if (!steps.length) throw new Error('No image engine is installed for this choice.')
  return steps
}

/** Whether an image engine folder holds this binary. A file check, no device probe. */
export function hasSdBinary(name: 'sd-cli' | 'sd-server'): boolean {
  return binRoots().some((root) =>
    ['sd-cuda', 'sd', 'sd-cpu'].some((folder) => fs.existsSync(path.join(root, folder, exe(name))))
  )
}

export async function findSdBinary(name: 'sd-cli' | 'sd-server'): Promise<string | null> {
  return (await findSdBinaries(name))[0]?.path ?? null
}

/** CUDA image binaries reuse the CUDA libraries already packaged for llama.cpp. */
export function sdRuntimeLibraryEnv(
  platform: NodeJS.Platform,
  binaryPath: string,
  inherited: Record<string, string | undefined> = {}
): Record<string, string> {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const binDir = pathApi.dirname(binaryPath)
  if (imageBackendForRuntime(platform, binaryPath) !== 'CUDA') {
    return nativeLibraryEnv(platform, binDir, inherited)
  }
  const cudaRuntime = pathApi.join(pathApi.dirname(binDir), 'cuda-runtime')
  if (platform === 'linux') {
    return nativeLibraryEnv(platform, binDir, {
      ...inherited,
      LD_LIBRARY_PATH: inherited.LD_LIBRARY_PATH
        ? `${cudaRuntime}:${inherited.LD_LIBRARY_PATH}`
        : cudaRuntime
    })
  }
  return nativeLibraryEnv(platform, binDir, {
    ...inherited,
    PATH: `${cudaRuntime}${path.win32.delimiter}${inherited.PATH ?? ''}`
  })
}

const execFileAsync = promisify(execFile)
