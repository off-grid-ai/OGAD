import path from 'node:path'

const ARCH_NAMES = new Map([
  [0, 'ia32'],
  [1, 'x64'],
  [2, 'armv7l'],
  [3, 'arm64'],
  [4, 'universal']
])

/** Where the app electron-builder is packing keeps its resources. */
export function packagedResourcesDir(context) {
  if (context.electronPlatformName !== 'darwin') {
    return path.join(context.appOutDir, 'resources')
  }
  return path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents',
    'Resources'
  )
}

/** The system and chip it is packing for, by the names Node uses. */
export function packageTarget(context) {
  const arch = ARCH_NAMES.get(context.arch)
  if (!arch) throw new Error(`Unsupported package architecture: ${String(context.arch)}`)
  return { platform: context.electronPlatformName, arch }
}
