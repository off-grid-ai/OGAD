import { useSyncExternalStore } from 'react'

/** Tailwind's `md`: below it a page's `md:` classes are off too. In CSS pixels, so zoom counts. */
const NARROW_BELOW = 768

function subscribe(onChange: () => void): () => void {
  window.addEventListener('resize', onChange)
  return () => window.removeEventListener('resize', onChange)
}

/** The window has no room for a list beside the thing it opens. */
export function useNarrowWindow(): boolean {
  return useSyncExternalStore(subscribe, () => window.innerWidth < NARROW_BELOW)
}
