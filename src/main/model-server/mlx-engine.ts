// Adding MLX to a Mac: the button in Settings, and the first MLX model someone downloads. OGAI-E sets it up.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { BrowserWindow } from 'electron'
import { ensureMlxEnv, mlxRunsHere, mlxStore, readEngineFolder } from 'ogai-e'
import { shareMlx } from '../llm/share-mlx'
import { dataDir, ogaiEngineDir } from '../runtime-env'
import { storeAllowsDownloadedEngines, storeDistribution } from '../store-distribution'
import type { MlxEngineStatus } from '../../shared/engine-updates'

/** The app's own cache, where MLX was put before OGAI-E, and OGAI-E's. One is a link to the other. */
const appCache = (): string => path.join(dataDir(), 'engine', 'cache')
const ogaiCache = (): string => path.join(dataDir(), 'ogai-e', 'lemonade', 'cache')
const isHere = (): boolean =>
  [appCache(), ogaiCache()].some((cache) => existsSync(path.join(mlxStore(cache), 'active.json')))

let adding: Promise<MlxEngineStatus> | null = null
let percent = 0

function statusNow(): MlxEngineStatus | undefined {
  if (!mlxRunsHere() || !storeAllowsDownloadedEngines(storeDistribution())) return undefined
  if (adding) return { state: 'installing', step: 'mlx', percent }
  return { state: isHere() ? 'installed' : 'missing' }
}

/** Whether MLX is here, on its way, or still to add; undefined where it cannot run. */
export const mlxEngineStatus = async (): Promise<MlxEngineStatus | undefined> => statusNow()

/** Asking again while it is on its way waits for the same one. */
export async function addMlxEngine(): Promise<MlxEngineStatus | undefined> {
  const now = statusNow()
  if (now?.state !== 'missing') return adding ?? now
  percent = 0
  // Begun on the next turn, so the first thing heard is that it is on its way.
  adding = Promise.resolve()
    .then(install)
    .finally(() => {
      adding = null
      changed()
    })
  changed()
  return adding
}

async function install(): Promise<MlxEngineStatus> {
  try {
    const dir = ogaiEngineDir()
    if (!dir) throw new Error('This build has no OGAI-E engines in it.')
    shareMlx(appCache(), ogaiCache())
    await ensureMlxEnv(readEngineFolder(dir), ogaiCache(), undefined, (done) => {
      percent = done
      changed()
    })
    return { state: 'installed' }
  } catch (error) {
    return { state: 'missing', error: (error as Error).message }
  }
}

function changed(): void {
  const status = statusNow()
  for (const window of BrowserWindow.getAllWindows())
    window.webContents.send('mlx-engine:changed', status)
}
