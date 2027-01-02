import type { CSSProperties, ReactNode } from 'react'
import { PageHeader } from '@offgrid/operator-ui/operator/experience'
import { cn } from '@renderer/lib/utils'
import { ScreenErrorBoundary } from './ScreenErrorBoundary'

/**
 * The one frame every top-level screen renders in: the library's PageHeader on the page
 * gutters, an optional toolbar row under it, then the screen's body on the same gutters.
 * The route host adds no padding of its own, so this is the only place the gutters live.
 * A screen never hand-rolls its own header or padding.
 *
 * The page fills the window at any width and any UI Size: it never caps and centres, which
 * left a wide window's chat list, chat and toolbar floating away from the left rail. A reading
 * width belongs to text inside a pane (a message column), never to the page.
 *
 * Two layout choices, both on this component:
 * - `fill`: the body does not scroll. It is a full-height column, and the screen scrolls
 *   its own regions (a list beside a detail, a thread above a composer).
 * - `bleed`: the documented opt-out for a full-bleed stage (a video watch stage, a canvas).
 *   The header stays on the gutters; the body spans edge to edge with no gutters.
 */
export interface PageShellProps {
  title: string
  /** One sentence under the title. */
  description?: ReactNode
  /** Small mono line above the title. */
  eyebrow?: ReactNode
  /** Right-aligned actions; keep to one primary. */
  actions?: ReactNode
  /** A row pinned under the header on the gutters: tabs, filters, search. */
  toolbar?: ReactNode
  /** The body is a full-height column and the screen scrolls its own regions. */
  fill?: boolean
  /** Opt out of the body gutters, for a full-bleed stage. */
  bleed?: boolean
  children?: ReactNode
  className?: string
  /** Inline style on the page, e.g. room reserved for a side canvas. */
  style?: CSSProperties
}

/** Page gutters and top padding: the guard test asserts every screen gets these. */
export const PAGE_GUTTER = 'px-8'
export const PAGE_TOP = 'pt-8'

export function PageShell({
  title,
  description,
  eyebrow,
  actions,
  toolbar,
  fill = false,
  bleed = false,
  children,
  className,
  style
}: PageShellProps): React.JSX.Element {
  return (
    <div
      data-slot="page-shell"
      data-bleed={bleed || undefined}
      className={cn('flex h-full min-h-0 flex-col', className)}
      style={style}
    >
      <div data-slot="page-shell-header" className={cn('shrink-0', PAGE_TOP, PAGE_GUTTER)}>
        <div className="w-full">
          {/* Keyed by the title, so a new title (another day, another project) reveals again. */}
          <PageHeader
            key={title}
            // The buttons come last; where they don't fit beside each other they take another line.
            className={cn(
              '[&>div:first-child]:max-w-full [&>div:last-child]:max-w-full [&>div:last-child]:flex-wrap',
              toolbar ? 'pb-5' : 'pb-6'
            )}
            title={title}
            description={description}
            eyebrow={eyebrow}
            actions={actions}
          />
          {toolbar ? <div className="pb-4">{toolbar}</div> : null}
        </div>
      </div>
      {/* One element is the body: the gutters and the scroll live together, so the
          shell adds as little depth as it can above every screen's content. */}
      <div
        data-slot="page-content"
        // Back/Forward restores the page's scroll position on this element (route-history).
        data-route-scroll={fill ? undefined : ''}
        className={cn(
          'min-h-0 flex-1',
          bleed ? 'w-full' : cn('w-full', PAGE_GUTTER),
          fill ? 'flex flex-col overflow-hidden pb-6' : 'overflow-y-auto pb-8'
        )}
      >
        {/* A crash in the screen stays in the screen: never a black window. */}
        <ScreenErrorBoundary resetKey={title}>{children}</ScreenErrorBoundary>
      </div>
    </div>
  )
}
