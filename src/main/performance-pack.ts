// The NVIDIA pack on this computer. OGAI-E fetches it, checks it, keeps it current and removes old ones; here is only
// where it goes, and what the rest of the app reads of it.
import path from 'node:path'
import { NvidiaPack } from 'ogai-e'
import { dataDir, isOnline, resourceFile } from './runtime-env'
import {
  cachedNvidiaDriverVersion,
  hasLinuxNvidiaDriver,
  hasWindowsNvidiaDriver
} from './nvidia-driver'

/**
 * Where packs live, newest location first. Windows installs go under Local AppData: Roaming
 * AppData syncs with roaming profiles, and a 7 GB pack would sync at every sign-in. A pack already
 * installed in the older location is still found.
 */
function packFolders(): string[] {
  const profile = path.join(dataDir(), 'performance-packs')
  const local =
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Off Grid AI Desktop', 'performance-packs')
      : null
  return local && local !== profile ? [local, profile] : [profile]
}

export const performancePack = new NvidiaPack({
  folders: packFolders,
  manifest: () => resourceFile('performance-packs.json'),
  driver: () => ({
    present:
      process.platform === 'win32'
        ? hasWindowsNvidiaDriver()
        : process.platform === 'linux' && hasLinuxNvidiaDriver(),
    version: cachedNvidiaDriverVersion()
  }),
  online: isOnline,
  use: (bin) => {
    if (bin) process.env.OFFGRID_PERFORMANCE_PACK_BIN = bin
    else delete process.env.OFFGRID_PERFORMANCE_PACK_BIN
  }
})

export const performancePackStatus = (): ReturnType<NvidiaPack['status']> =>
  performancePack.status()

/** The pack's programs, whether or not the app has started using them yet. */
export const installedPerformancePackBin = (): string | null => performancePack.bin
