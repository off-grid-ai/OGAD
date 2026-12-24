import { mkdirSync } from 'fs'
import path from 'path'

/** Our own folder for compiled GPU programs, or null when it can't be made. The driver doesn't create
 *  it, and saves nothing at all when it is missing. */
function ownShaderCacheDir(inherited: Record<string, string | undefined>): string | null {
  const cacheHome =
    inherited.XDG_CACHE_HOME || (inherited.HOME && path.posix.join(inherited.HOME, '.cache'))
  if (!cacheHome) return null
  const dir = path.posix.join(cacheHome, 'off-grid-ai', 'gpu')
  try {
    mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return null
  }
}

/** NVIDIA's Linux driver keeps every app's compiled GPU programs in one folder and stops saving at
 *  1 GB. Past that, each engine start compiles again: the first picture took 41 s, not 0.8 s. Our
 *  engines use a folder of their own, so other apps can't fill it. */
export function nvidiaShaderCacheEnv(
  inherited: Record<string, string | undefined> = {}
): Record<string, string> {
  const env: Record<string, string> = {}
  if (inherited.__GL_SHADER_DISK_CACHE_SIZE === undefined) {
    env.__GL_SHADER_DISK_CACHE_SIZE = '4294967296'
  }
  if (inherited.__GL_SHADER_DISK_CACHE_PATH === undefined) {
    const dir = ownShaderCacheDir(inherited)
    if (dir) env.__GL_SHADER_DISK_CACHE_PATH = dir
  }
  return env
}

/** Loader search path for a native server and libraries staged in one directory. */
export function nativeLibraryEnv(
  platform: NodeJS.Platform,
  binDir: string,
  inherited: Record<string, string | undefined> = {}
): Record<string, string> {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const folder = pathApi.basename(binDir)
  const cudaEnv: Record<string, string> =
    (folder.endsWith('-cuda') || (platform === 'win32' && folder === 'whisper')) &&
    inherited.CUDA_CACHE_MAXSIZE === undefined
      ? { CUDA_CACHE_MAXSIZE: '4294967296' }
      : {}
  if (platform === 'darwin') return { ...cudaEnv, DYLD_LIBRARY_PATH: binDir }
  if (platform === 'linux') {
    return {
      ...cudaEnv,
      ...nvidiaShaderCacheEnv(inherited),
      LD_LIBRARY_PATH: inherited.LD_LIBRARY_PATH ? `${binDir}:${inherited.LD_LIBRARY_PATH}` : binDir
    }
  }
  if (platform === 'win32') {
    return {
      ...cudaEnv,
      GGML_VK_DISABLE_BFLOAT16: '1',
      PATH: `${binDir}${path.win32.delimiter}${inherited.PATH ?? ''}`
    }
  }
  return cudaEnv
}
