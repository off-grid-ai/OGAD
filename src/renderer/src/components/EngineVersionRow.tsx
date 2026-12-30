import React from 'react'
import { IconCircleCheck, IconDownload, IconTrash, IconX } from '@tabler/icons-react'
import { Button } from '@offgrid/operator-ui/operator/coss/button'
import { IconTip } from './IconTip'
import { ENGINE_NAMES, type EngineVersion } from '../../../shared/engine-model-id'

/** One row of a model's page: the same model for another engine of this computer (MLX, LiteRT). */
export function EngineVersionRow({
  version,
  size,
  installed,
  active,
  progress,
  busy,
  onDownload,
  onCancel,
  onUse,
  onDelete
}: {
  version: EngineVersion
  size: string
  installed: boolean
  active: boolean
  progress?: { percent: number; status?: string; error?: string }
  busy: boolean
  onDownload: () => void
  onCancel: () => void
  onUse: () => void
  onDelete: () => void
}): React.JSX.Element {
  const failed = progress?.status === 'failed'
  const downloading = !!progress && !failed && progress.status !== 'completed'
  const iconButton = (
    label: string,
    icon: React.ReactNode,
    onClick: () => void
  ): React.JSX.Element => (
    <IconTip label={label}>
      <Button
        size="icon-xs"
        variant="ghost"
        onClick={onClick}
        aria-label={`${label} ${version.name}`}
        className="shrink-0 text-neutral-300 hover:text-green-500"
      >
        {icon}
      </Button>
    </IconTip>
  )
  return (
    <div className="mb-2 flex items-start justify-between gap-2 rounded border border-neutral-800 px-3 py-2">
      <div className="min-w-0">
        <p className="text-xs text-neutral-200">
          {[ENGINE_NAMES[version.format], version.quant].filter(Boolean).join(' · ')}
        </p>
        <p className="mt-0.5 text-xs text-neutral-500">
          {downloading ? `${size} · ${Math.round(progress.percent)}%` : size}
        </p>
        <p className="mt-0.5 break-all text-xs text-neutral-600">{version.name}</p>
        {failed && progress.error && (
          <p role="alert" className="mt-0.5 text-xs text-red-400">
            {progress.error}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {downloading ? (
          iconButton('Cancel', <IconX className="h-3.5 w-3.5" />, onCancel)
        ) : installed ? (
          <>
            {active ? (
              <span className="flex items-center gap-1 text-xs text-green-500">
                <IconCircleCheck className="h-4 w-4" /> Active
              </span>
            ) : (
              <Button
                size="xs"
                variant="ghost"
                onClick={onUse}
                disabled={busy}
                aria-label={`Use ${version.name}`}
              >
                Use
              </Button>
            )}
            {iconButton('Delete', <IconTrash className="h-3.5 w-3.5" />, onDelete)}
          </>
        ) : (
          iconButton('Download', <IconDownload className="h-3.5 w-3.5" />, onDownload)
        )}
      </div>
    </div>
  )
}
