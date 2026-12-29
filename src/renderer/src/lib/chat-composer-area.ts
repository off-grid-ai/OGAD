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

// A box also moves when what sits above it in its container grows (the queue, the project name,
// image options) while the box keeps its size, so its container is watched too.
const watched = new Map<HTMLElement, number>()
function watch(element: HTMLElement): void {
  watched.set(element, (watched.get(element) ?? 0) + 1)
  if (watched.get(element) === 1) observer?.observe(element)
}
function unwatch(element: HTMLElement): void {
  const count = (watched.get(element) ?? 1) - 1
  if (count > 0) return void watched.set(element, count)
  watched.delete(element)
  observer?.unobserve(element)
}

/** Ref for a message box: tracked while it is on the page. */
export function trackChatComposer(element: HTMLElement | null): (() => void) | undefined {
  if (!element) return undefined
  const container = element.parentElement
  composers.add(element)
  watch(element)
  if (container) watch(container)
  measure()
  return () => {
    composers.delete(element)
    unwatch(element)
    if (container) unwatch(container)
    measure()
  }
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('resize', measure)
  listeners.add(listener)
  // The window may have changed height while nothing listened: start from where the box is now.
  measure()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) window.removeEventListener('resize', measure)
  }
}

/** The top edge of the highest message box on screen, in window pixels; null when none shows. */
export function useChatComposerTop(): number | null {
  return useSyncExternalStore(subscribe, () => top)
}
