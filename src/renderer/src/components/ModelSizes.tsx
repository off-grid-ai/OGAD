import React, { useState } from 'react'
import {
  IconCircleCheck,
  IconDeviceDesktop,
  IconDownload,
  IconTrash,
  IconX
} from '@tabler/icons-react'
import { Button } from '@offgrid/operator-ui/operator/coss/button'
import { CHAT_ENGINE_NAMES, type ChatEngine } from '@offgrid/models'
import { IconTip } from './IconTip'
import { type ModelPage, type ModelSize } from '../lib/model-sizes'

export interface SizeState {
  installed: boolean
  active: boolean
  progress?: { percent: number; status?: string; error?: string }
}

/**
 * A chat model's page: the ways to run it, each said as what it gets you, and under them the one download to start
 * with. Every other size is a click away. The phone app lays its page out the same way, from the same shared rule.
 */
export function ModelSizes({
  modelName,
  chooseEngine,
  page,
  onEngine,
  isHere,
  stateOf,
  formatSize,
  busy,
  canDownload,
  onDownload,
  onCancel,
  onUse,
  onDelete
}: {
  modelName: string
  /** A chat model has an engine to choose; a picture, voice or search model is only its sizes. */
  chooseEngine: boolean
  page: ModelPage
  onEngine: (engine: ChatEngine) => void
  isHere: (size: ModelSize) => boolean
  stateOf: (size: ModelSize) => SizeState
  formatSize: (bytes: number) => string
  busy: boolean
  canDownload: (size: ModelSize) => boolean
  onDownload: (size: ModelSize) => void
  onCancel: (size: ModelSize) => void
  onUse: (size: ModelSize) => void
  onDelete: (size: ModelSize) => void
}): React.JSX.Element | null {
  const [showAll, setShowAll] = useState(false)
  const { engines, here, engine, group, stickers } = page
  if (!engine || !group) return null

  const listAll = showAll || group.choices.length === 0
  // The recommended size, and any already here. Every other one waits under "More versions".
  const isFirstLook = (size: ModelSize, word?: string): boolean =>
    word === 'Recommended' || isHere(size)
  const all: { size: ModelSize; title: string; word?: string }[] = [
    ...group.choices.map(({ item, word }) => ({ size: item, title: word as string, word })),
    ...group.rest.map((size) => ({ size, title: size.bits ?? size.format ?? 'Another size' }))
  ]
  const shown = all.filter(({ size, word }) => listAll || isFirstLook(size, word))

  return (
    <>
      {chooseEngine && engines.length > 1 && (
        <div className="mb-4">
          <h3 className="mb-2 text-sm text-white">Pick the one that suits you</h3>
          <div
            role="radiogroup"
            aria-label="Pick the one that suits you"
            className="space-y-2"
            onKeyDown={(event) => {
              // One stop for Tab, and the arrow keys move the choice, as radio buttons do.
              const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key]
              if (!step) return
              event.preventDefault()
              const at = stickers.findIndex((sticker) => sticker.engine === engine)
              const next = (at + step + stickers.length) % stickers.length
              onEngine(stickers[next]!.engine)
              event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus()
            }}
          >
            {stickers.map(({ engine: option, title, line, name, bytes }) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={option === engine}
                tabIndex={option === engine ? 0 : -1}
                onClick={() => onEngine(option)}
                className={`flex w-full items-center gap-2 rounded border px-3 py-2 text-left transition-colors duration-150 ${
                  option === engine
                    ? 'border-green-500/60 bg-green-500/5'
                    : 'border-neutral-800 hover:border-neutral-600'
                }`}
              >
                <span className="min-w-0 flex-1">
                  <span
                    className={`block text-xs ${option === engine ? 'text-green-500' : 'text-neutral-200'}`}
                  >
                    {title}
                  </span>
                  <span className="mt-0.5 block text-xs text-neutral-400">{line}</span>
                </span>
                {here.includes(option) && (
                  <IconDeviceDesktop
                    className="h-3.5 w-3.5 shrink-0 text-neutral-400"
                    role="img"
                    aria-label="on this computer"
                  />
                )}
                <span className="shrink-0 text-right text-xs tabular-nums">
                  {bytes > 0 && <span className="block text-neutral-400">{formatSize(bytes)}</span>}
                  <span className="mt-0.5 block text-neutral-500">{name}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="text-sm text-white">{listAll ? 'Every version' : 'Your download'}</h3>
        {chooseEngine && engines.length === 1 && (
          <span className="text-xs text-neutral-500">{CHAT_ENGINE_NAMES[engine]}</span>
        )}
      </div>
      <ul className="space-y-2">
        {shown.map(({ size, title }) => (
          <SizeRow
            key={size.key}
            size={size}
            title={title}
            label={[modelName, title, showAll && title === size.bits ? size.format : null]
              .filter(Boolean)
              .join(', ')}
            facts={[
              // A big GGUF comes in parts: its size is all of them, never the first part's few MB.
              formatSize(size.partsBytes ?? size.sizeBytes),
              title === size.bits ? null : size.bits,
              listAll && title !== size.format ? size.format : null,
              size.fit === 'risky' ? 'Too big' : size.fit === 'tight' ? 'Tight' : null,
              size.partsBytes === undefined ? null : 'in parts'
            ]}
            state={stateOf(size)}
            busy={busy}
            canDownload={canDownload(size)}
            onDownload={() => onDownload(size)}
            onCancel={() => onCancel(size)}
            onUse={() => onUse(size)}
            onDelete={() => onDelete(size)}
          />
        ))}
      </ul>
      {group.choices.length > 0 && all.some(({ size, word }) => !isFirstLook(size, word)) && (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => setShowAll((all) => !all)}
          className="mt-2 text-xs text-neutral-500"
        >
          {showAll ? 'Fewer versions' : 'More versions'}
        </Button>
      )}
    </>
  )
}

function SizeRow({
  title,
  label,
  facts,
  state: { installed, active, progress },
  busy,
  canDownload,
  onDownload,
  onCancel,
  onUse,
  onDelete
}: {
  size: ModelSize
  title: string
  label: string
  facts: (string | null | undefined)[]
  state: SizeState
  busy: boolean
  canDownload: boolean
  onDownload: () => void
  onCancel: () => void
  onUse: () => void
  onDelete: () => void
}): React.JSX.Element {
  const failed = progress?.status === 'failed'
  const downloading = !!progress && !failed && progress.status !== 'completed'
  const iconButton = (
    action: string,
    icon: React.ReactNode,
    onClick: () => void,
    disabled = false
  ): React.JSX.Element => (
    <IconTip label={action}>
      <Button
        size="icon-xs"
        variant="ghost"
        onClick={onClick}
        disabled={disabled}
        aria-label={`${action} ${label}`}
        className="shrink-0 text-neutral-300 hover:text-green-500 disabled:cursor-not-allowed disabled:opacity-40"
      >
        {icon}
      </Button>
    </IconTip>
  )
  return (
    <li className="flex items-center justify-between gap-2 rounded border border-neutral-800 px-3 py-2">
      <div className="min-w-0">
        <p className="text-xs text-neutral-200">{title}</p>
        <p className="mt-0.5 text-xs text-neutral-500">
          {[...facts, downloading ? `${Math.round(progress.percent)}%` : null]
            .filter(Boolean)
            .join(' · ')}
        </p>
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
                aria-label={`Use ${label}`}
              >
                Use
              </Button>
            )}
            {iconButton('Delete', <IconTrash className="h-3.5 w-3.5" />, onDelete)}
          </>
        ) : (
          iconButton('Download', <IconDownload className="h-3.5 w-3.5" />, onDownload, !canDownload)
        )}
      </div>
    </li>
  )
}
