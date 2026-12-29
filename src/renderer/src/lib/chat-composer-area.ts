import { useSyncExternalStore } from 'react'

// Where Chat's message boxes are, so anything floating over the app stays clear of them. A box
// grows with its text, and split view shows several.

const composers = new Set<HTMLElement>()
const listeners = new Set<() => void>()
let top: number | null = null

function measure(): void {
  // A hidden box (Chat behind another screen, a pane that shares one box) has no height.
  const tops = [...composers]
    .map((element) => element.getBoundingClientRect())
    .filter((rect) => rect.height > 0)
    .map((rect) => rect.top)
  const next = tops.length > 0 ? Math.min(...tops) : null
  if (next === top) return
  top = next
  for (const listener of listeners) listener()
}

const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)

/** Ref for a message box: tracked while it is on the page. */
export function trackChatComposer(element: HTMLElement | null): (() => void) | undefined {
  if (!element) return undefined
  composers.add(element)
  observer?.observe(element)
  measure()
  return () => {
    composers.delete(element)
    observer?.unobserve(element)
    measure()
  }
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('resize', measure)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) window.removeEventListener('resize', measure)
  }
}

/** The top edge of the highest message box on screen, in window pixels; null when none shows. */
export function useChatComposerTop(): number | null {
  return useSyncExternalStore(subscribe, () => top)
}
