/**
 * Real screens of what the app does, the same pictures the guide shows, as tiles that fill the
 * space they are given (ported from the phone app's iPad layout). The welcome and the picks steps
 * show four: with `ids` (the features picked so far) those come first, so the pictures follow each
 * pick. With `only` and `onPick` (How it works, More like this) exactly those topics are tiles, and
 * a click opens each one.
 */
import { useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { currentPlatform } from '@renderer/lib/device'
import { cn } from '@renderer/lib/utils'
import { guideTopics, type GuideTopic } from './guideKnowledge'
import { GuideMediaView } from './GuideMediaView'
import { chunk, columnsForSpace } from './tileColumns'

/** What the welcome shows when nothing is picked yet: the core of the app, then what sets it apart. */
const SHOWN = ['chat', 'meetings', 'images', 'projects'] as const
const COUNT = 4
/** About the height of a tile's caption and gaps, for its picture's shape. */
const CAPTION = 56

export function GuideTiles({
  ids = [],
  only = false,
  onPick,
  testIdPrefix = 'guide-tile',
  className,
  label
}: Readonly<{
  ids?: readonly string[]
  /** Show exactly `ids` (every one, with or without a picture), not a set of four. */
  only?: boolean
  /** Each tile opens this topic. */
  onPick?: (id: string) => void
  /** Each clickable tile's test id is `${testIdPrefix}-${id}`. */
  testIdPrefix?: string
  className?: string
  /** The grid's accessible name, when it is a list of things to open. */
  label?: string
}>): ReactElement {
  const topics = useMemo(() => {
    const all = guideTopics(currentPlatform(), { unsupported: true })
    const find = (id: string): GuideTopic | undefined => all.find((t) => t.id === id)
    if (only) return ids.map(find).filter((t): t is GuideTopic => Boolean(t))
    // A picture of something this computer cannot do yet would promise too much.
    return [...new Set([...ids, ...SHOWN])]
      .map(find)
      .filter((t): t is GuideTopic => Boolean(t?.media && !t.notHere))
      .slice(0, COUNT)
  }, [ids, only])

  const ref = useRef<HTMLDivElement>(null)
  const [space, setSpace] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      const width = Math.round(entry.contentRect.width)
      const height = Math.round(entry.contentRect.height)
      setSpace((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height }
      )
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const columns = columnsForSpace(topics.length, space.width, space.height)
  const rows = chunk(topics, columns)
  // A picture fills its tile (cropped a little) when their shapes are close; when they are far
  // apart (one tall tile, a short band) it shows whole, so no part of the screen is cut away.
  const tileShape =
    space.width > 0 && rows.length > 0
      ? space.width / columns / Math.max(1, space.height / rows.length - CAPTION)
      : 0
  const fills = (topic: GuideTopic): boolean => {
    if (!topic.media || tileShape <= 0) return false
    const ratio = topic.media.aspect / tileShape
    return ratio > 0.55 && ratio < 1.9
  }

  const body = (topic: GuideTopic): ReactElement => (
    <>
      <span className="relative block min-h-0 flex-1 overflow-hidden rounded-lg">
        {topic.media ? (
          <GuideMediaView
            media={topic.media}
            label={topic.label}
            className={cn(
              'absolute inset-0 h-full',
              fills(topic) ? 'object-cover object-top' : 'object-contain'
            )}
          />
        ) : (
          <span className="absolute inset-0 grid place-items-center">
            <topic.icon aria-hidden="true" className="h-12 w-12 text-primary" />
          </span>
        )}
      </span>
      <span className="grid shrink-0 gap-0.5 text-center">
        {onPick ? (
          <span className="truncate text-sm text-foreground">
            {topic.label}
            {topic.pro ? (
              <span className="ml-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
                Pro
              </span>
            ) : null}
          </span>
        ) : null}
        <span className="line-clamp-2 text-xs text-muted-foreground">{topic.tagline}</span>
      </span>
    </>
  )

  const tile =
    'flex min-h-0 min-w-0 flex-1 flex-col gap-2 rounded-xl border border-border bg-card/60 p-3'
  const Wrapper = label ? 'nav' : 'div'
  return (
    <Wrapper
      ref={ref}
      aria-label={label}
      data-testid="guide-tiles"
      className={cn('flex h-full min-h-0 w-full flex-col gap-3', className)}
    >
      {rows.map((row) => (
        <div key={row[0]!.id} className="flex min-h-0 flex-1 gap-3">
          {row.map((topic) =>
            onPick ? (
              <button
                key={topic.id}
                type="button"
                onClick={() => onPick(topic.id)}
                aria-label={topic.label}
                data-testid={`${testIdPrefix}-${topic.id}`}
                className={cn(
                  tile,
                  'text-left transition-[transform,border-color] duration-150 hover:border-primary/60 active:scale-[0.98]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60'
                )}
              >
                {body(topic)}
              </button>
            ) : (
              <div key={topic.id} className={tile}>
                {body(topic)}
              </div>
            )
          )}
        </div>
      ))}
    </Wrapper>
  )
}
