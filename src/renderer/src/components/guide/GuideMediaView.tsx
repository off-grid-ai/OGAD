import type { ReactElement } from 'react'
import { cn } from '@renderer/lib/utils'
import type { GuideMedia } from './guideMedia'

/** A guide picture or clip. The app's theme is data-theme on <html>, so the light take shows only there. */
export function GuideMediaView({
  media,
  label,
  className
}: Readonly<{ media: GuideMedia; label: string; className?: string }>): ReactElement {
  if (media.kind === 'clip') {
    return (
      <video
        key={media.src}
        src={media.src}
        className={cn('block w-full', className)}
        autoPlay
        muted
        loop
        playsInline
        aria-label={label}
      />
    )
  }
  return (
    <>
      <img
        src={media.dark}
        alt={label}
        className={cn('block w-full object-contain [[data-theme=light]_&]:hidden', className)}
      />
      <img
        src={media.light}
        alt={label}
        className={cn('hidden w-full object-contain [[data-theme=light]_&]:block', className)}
      />
    </>
  )
}
