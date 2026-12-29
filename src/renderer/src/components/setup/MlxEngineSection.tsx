import { useEffect, useState } from 'react'
import { CheckCircle, CircleNotch, DownloadSimple } from '@phosphor-icons/react'
import { LiveStatus, SettingRow } from '@offgrid/operator-ui/operator/presence'
import { TextShimmer } from '@offgrid/operator-ui/operator/text-shimmer'
import type { MlxEngineStatus } from '../../../../shared/engine-updates'
import { IconTip } from '../IconTip'
import { Button } from '../ui/button'

const LABELS: Record<MlxEngineStatus['state'], string> = {
  missing: 'Add MLX',
  installing: 'Adding MLX...',
  installed: 'MLX is ready'
}

/** The engine folder (about 11 MB) and MLX's own Python environment (about 530 MB). */
const SIZE = 'about 540 MB'

/** What the install is doing now, with how far it is. */
function progressText({ step, percent, waiting }: MlxEngineStatus): string {
  if (waiting) return 'Waiting for other engine downloads to finish...'
  const done = percent === undefined ? '' : ` ${percent}%`
  return step === 'engine' ? `Downloading the MLX engine...${done}` : `Installing MLX...${done}`
}
const ICONS = { missing: DownloadSimple, installing: CircleNotch, installed: CheckCircle }

/** Adds MLX, which runs chat models saved in Apple's MLX format. Shown on every Mac it can run on. */
export function MlxEngineSection(): React.ReactElement | null {
  const [status, setStatus] = useState<MlxEngineStatus>()
  const install = (): void => {
    setStatus((now) => (now?.state === 'installing' ? now : { state: 'installing' }))
    void window.api.mlxEngine
      .install()
      .then(setStatus)
      .catch(() => setStatus({ state: 'missing', error: 'MLX did not install.' }))
  }

  useEffect(() => {
    // An older preload has no such call.
    const mlx = window.api.mlxEngine as typeof window.api.mlxEngine | undefined
    void mlx
      ?.status()
      .then((now) => {
        setStatus(now)
        // An install started before this screen opened: asking again waits for that same one.
        if (now?.state === 'installing') install()
      })
      .catch(() => {})
    return mlx?.onChanged((now) => now && setStatus(now))
  }, [])

  if (!status) return null
  const { state, error } = status
  const Icon = ICONS[state]
  return (
    <div className="mt-4 border-t border-neutral-800 pt-4">
      <SettingRow
        title="MLX models"
        description={`Runs chat models saved in Apple's MLX format from your models folder. Takes ${SIZE}.`}
        className="py-0"
        toggle={
          <IconTip label={LABELS[state]}>
            <Button
              size="icon-xs"
              variant="outline"
              aria-label={LABELS[state]}
              aria-busy={state === 'installing' || undefined}
              disabled={state !== 'missing'}
              onClick={install}
            >
              <Icon className={state === 'installing' ? 'animate-spin' : undefined} />
            </Button>
          </IconTip>
        }
      />
      {state === 'installing' ? (
        <p role="status" aria-busy="true" className="mt-2 text-xs text-neutral-500">
          <TextShimmer as="span">{progressText(status)}</TextShimmer>
        </p>
      ) : null}
      {error ? <LiveStatus className="mt-2 text-xs text-red-400">{error}</LiveStatus> : null}
    </div>
  )
}
