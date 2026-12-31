// The chat model this computer is offered first: the same Fast, Balanced or Best the Models screen
// shows. Its own module so the gateway can suggest a model without loading the setup service.
import os from 'os'
import { desktopCatalog, isAppOnlyModel } from './models-manager'
import { llm } from './llm'
import { totalBytes } from './model-sizing'
import type { RecMode } from './models/setup-types'
import { normalizeMode, recommendBudgetFraction } from './models/setup-logic'

function ramGb(): number {
  return Math.round(os.totalmem() / 1e9)
}

/** True on an Intel Mac, where every engine runs on the processor. */
export const processorOnly = (): boolean => process.platform === 'darwin' && process.arch === 'x64'

/** Read performanceMode from settings, normalized to a RecMode (defaults balanced). */
export function settingsMode(): RecMode {
  try {
    return normalizeMode((llm.getSettings() as { performanceMode?: string }).performanceMode)
  } catch {
    return 'balanced'
  }
}

export async function recommendChatModel(
  modeOverride?: RecMode
): Promise<{ id: string; name: string } | null> {
  const { recommendForRam, pickModelsForDevice, pickForMode, toPickCandidate, quickOnProcessor } =
    await import('@offgrid/models')
  const CATALOG = await desktopCatalog()
  const gb = ramGb()
  const mode: RecMode = modeOverride ?? settingsMode()
  // The same Fast, Balanced and Best the Models screen shows, from the recommended catalog (the
  // shared catalog and catalog/models.json): Conservative takes Fast, Extreme takes Best.
  const pool = CATALOG.filter(
    (m) =>
      (m.kind === 'text' || m.kind === 'vision') &&
      !m.quantOf &&
      m.availability !== 'coming_soon' &&
      !isAppOnlyModel(m.id)
  )
  const picks = pickModelsForDevice(
    pool
      .map((m) => toPickCandidate(m, totalBytes(m as never)))
      .filter((m) => !processorOnly() || quickOnProcessor(m)),
    gb
  )
  const picked = pool.find((m) => m.id === pickForMode(picks, mode))
  if (picked) return { id: picked.id, name: picked.name }
  // A machine too small for any pick still gets the smallest chat model that fits. People expect to add
  // a photo, so this one reads them too, like every pick.
  const { chooseChatModel, recommendedParamCeiling } = await import('./model-sizing')
  const maxParams = Math.min(recommendForRam(gb).maxParams, recommendedParamCeiling(gb, mode))
  const seesPhotos = pool.filter((m) => m.kind === 'vision')
  const pick = chooseChatModel(
    seesPhotos as never,
    gb,
    maxParams,
    recommendBudgetFraction(mode)
  ) as { id: string; name: string } | null
  return pick ? { id: pick.id, name: pick.name } : null
}
