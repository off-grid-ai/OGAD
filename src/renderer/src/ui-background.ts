import { useEffect, useState } from 'react'

// Dotted background (Settings > UI). On by default. Off leaves the plain theme background, which
// some people need to tell text and panels apart. Saved in localStorage like the theme.

const KEY = 'og-background-dots'
const CHANGED = 'og:background-dots-changed'

export function backgroundDotsOn(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off'
  } catch {
    return true
  }
}

export function setBackgroundDots(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off')
  } catch {
    /* The event below still changes this session. */
  }
  window.dispatchEvent(new CustomEvent<boolean>(CHANGED, { detail: on }))
}

/** Whether the dotted background shows, kept current when the switch changes. */
export function useBackgroundDots(): boolean {
  const [on, setOn] = useState(backgroundDotsOn)
  useEffect(() => {
    const handle = (event: Event): void => setOn((event as CustomEvent<boolean>).detail)
    window.addEventListener(CHANGED, handle)
    return () => window.removeEventListener(CHANGED, handle)
  }, [])
  return on
}
