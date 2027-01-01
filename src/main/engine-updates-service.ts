// The app's engine updates: OGAI-E's updater with this app's settings, data folder and NVIDIA check.
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { createEngineUpdater, proveEngine } from 'ogai-e'
import { getSetting, saveSetting } from './database'
import { performancePack } from './performance-pack'
import {
  binRoots,
  dataDir,
  ogaiEngineDir,
  SHIPPED_ENGINE_PINS,
  useEngineRoots
} from './runtime-env'
import { storeAllowsDownloadedEngines, storeDistribution } from './store-distribution'
import { hasLinuxNvidiaDriver, hasWindowsNvidiaDriver } from './nvidia-driver'

/** Setting key; engines stay current unless the user turns this off. */
const KEEP_ENGINES_UPDATED = 'keepEnginesUpdated'

export const engineUpdater = createEngineUpdater({
  platform: process.platform,
  arch: process.arch,
  dataDir,
  appVersion: () => app.getVersion(),
  shippedPins: SHIPPED_ENGINE_PINS,
  enabled: () =>
    storeAllowsDownloadedEngines(storeDistribution()) &&
    getSetting<boolean>(KEEP_ENGINES_UPDATED, true) !== false,
  setEnabled: (enabled) => saveSetting(KEEP_ENGINES_UPDATED, enabled),
  hasNvidiaGpu: () =>
    process.platform === 'win32'
      ? hasWindowsNvidiaDriver()
      : process.platform === 'linux' && hasLinuxNvidiaDriver(),
  packBin: () => process.env.OFFGRID_PERFORMANCE_PACK_BIN ?? null,
  // The Visual C++ runtime comes with OGAI-E's search engine, and with the app's own llama while it has one
  // (scripts/fetch-win-binaries.ps1).
  vcRuntimeDir: () => {
    const ogaiE = ogaiEngineDir()
    return (
      [
        ...(ogaiE ? [path.join(ogaiE, 'bin', 'ort-server')] : []),
        ...binRoots().map((root) => path.join(root, 'llama'))
      ].find((dir) => fs.existsSync(path.join(dir, 'VCRUNTIME140.dll'))) ?? null
    )
  },
  onNvidiaPack: (pack) => performancePack.offer(pack),
  use: useEngineRoots,
  prove: (engineDir) => proveEngine(engineDir, ogaiEngineDir())
})
