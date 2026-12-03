/**
 * A picks step on the desktop, laid out the way the phone app lays it out on an iPad held sideways:
 * the choices scroll on the left half, and the right half shows real screens of what is picked,
 * changing as the picks change. Two equal halves, so a long line in the picks never squeezes the
 * pictures, and the window is full top to bottom.
 */
import type { JSX, ReactNode } from 'react'
import { guideTopicsFor } from '@offgrid/features'
import { GuideTiles } from '../guide/GuideTiles'
import type { Picks } from './picks'

export function PicksLayout({
  picks,
  children
}: Readonly<{ picks: Picks; children: ReactNode }>): JSX.Element {
  const pictureIds = guideTopicsFor(picks.parts, 'desktop')
  return (
    <div className="grid h-full min-h-0 w-full grid-cols-2 gap-10">
      <div className="min-h-0 min-w-0 overflow-y-auto pr-2">
        <div className="flex min-h-full flex-col gap-6">{children}</div>
      </div>
      <div className="min-h-0 min-w-0" data-testid="onboarding-pictures">
        <GuideTiles ids={pictureIds} />
      </div>
    </div>
  )
}
