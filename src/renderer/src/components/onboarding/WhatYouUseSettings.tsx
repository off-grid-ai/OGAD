/**
 * Settings → What you use: the onboarding picks, changed any time. Saves on every tap. Each picked
 * use says whether it can run on this computer, and its one step when it cannot (shared readiness).
 */
import { useCallback, useEffect, useState, type JSX } from 'react'
import {
  partReadiness,
  tierOf,
  type DeviceModels,
  type FeaturePart,
  type Readiness
} from '@offgrid/features'
import { readDeviceModels } from '@renderer/lib/device-models'
import { WhatYouUse } from './PickSteps'
import { loadPicks, savePicks, togglePartAnywhere, type Picks } from './picks'
import { useRendererEntitlement } from '@renderer/bootstrap/useRendererEntitlement'

export function WhatYouUseSettings(): JSX.Element {
  const [picks, setPicks] = useState<Picks>(loadPicks)
  const [models, setModels] = useState<DeviceModels | null>(null)
  const { isPro: pro } = useRendererEntitlement()
  const refresh = useCallback(() => {
    readDeviceModels()
      .then(setModels)
      .catch(() => setModels(null))
  }, [])
  // Read again when the window comes back: the step for a row (Models, a download) happens elsewhere.
  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])
  const readinessOf = (part: FeaturePart): Readiness | null =>
    models && (tierOf(part, 'desktop') !== 'pro' || pro)
      ? partReadiness(part.modelKinds, models)
      : null
  return (
    <WhatYouUse
      picks={picks}
      readinessOf={readinessOf}
      onToggle={(id) => {
        const next = togglePartAnywhere(picks, id)
        setPicks(next)
        savePicks(next)
        refresh()
      }}
    />
  )
}
