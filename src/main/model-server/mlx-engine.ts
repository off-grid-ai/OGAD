// Adding MLX to a Mac: the button in Settings, and the first MLX model someone downloads.
import { BrowserWindow } from 'electron'
import { engineUpdater } from '../engine-updates-service'
import { storeAllowsDownloadedEngines, storeDistribution } from '../store-distribution'
import { MLX_ENGINE_ID, type MlxEngineStatus } from '../../shared/engine-updates'

const engineApi = async (): Promise<typeof import('./engine-api').engineApi> =>
  (await import('./engine-api')).engineApi

/** Whether MLX is here, on its way, or still to add; undefined where it cannot run. */
export async function mlxEngineStatus(): Promise<MlxEngineStatus | undefined> {
  if (!storeAllowsDownloadedEngines(storeDistribution())) return undefined
  return (await engineApi()).mlx
}

export async function addMlxEngine(): Promise<MlxEngineStatus | undefined> {
  if (!storeAllowsDownloadedEngines(storeDistribution())) return undefined
  const api = await engineApi()
  // The Mac's MLX engine folder is on demand: adding MLX downloads it from the engine store first.
  const changed = (): void =>
    BrowserWindow.getAllWindows().forEach((window) =>
      window.webContents.send('mlx-engine:changed', api.mlx)
    )
  return api.addMlx(
    (percent, waiting) => engineUpdater.add(MLX_ENGINE_ID, percent, waiting),
    changed
  )
}
