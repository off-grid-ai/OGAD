import { useEffect, useRef, useState } from 'react'
import { cn } from '@renderer/lib/utils'

type Edge = 'above' | 'below'

interface OverflowFadeProps {
  className: string
  children: React.ReactNode
  /** Which edges fade. Most lists start at their top, so only the bottom needs to say there is more. */
  edges?: 'bottom' | 'both'
  /** What the area shows as chosen. Its row, marked `aria-current`, comes into view when this changes, and when the
   *  area gets taller or shorter (a zoom, a resized window). A person's own scrolling is never undone. */
  current?: string
}

/** A scroll area whose edge fades while there is more past it, never a half-cut row. */
export function OverflowFade({
  className,
  children,
  edges = 'bottom',
  current
}: Readonly<OverflowFadeProps>): React.ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState('')

  useEffect(() => {
    const el = box.current
    if (!el) return undefined
    const check = (): void => {
      const past: Edge[] = []
      if (edges === 'both' && el.scrollTop > 2) past.push('above')
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) past.push('below')
      setMore(past.join(' '))
    }
    check()
    const observer = new ResizeObserver(check)
    observer.observe(el)
    for (const child of el.children) observer.observe(child)
    el.addEventListener('scroll', check, { passive: true })
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', check)
    }
  }, [edges])

  useEffect(() => {
    const el = box.current
    if (!el || current === undefined) return undefined
    const reveal = (): void =>
      el.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
    let height = el.clientHeight
    reveal()
    // Only its height: a hovered menu gets wider, and its rows must not move under the pointer.
    const observer = new ResizeObserver(() => {
      if (el.clientHeight === height) return
      height = el.clientHeight
      reveal()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [current])

  return (
    <div
      ref={box}
      // main.css draws the fade from `data-more`.
      data-more={more}
      className={cn('overflow-fade', className)}
    >
      {children}
    </div>
  )
}
