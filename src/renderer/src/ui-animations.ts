import { useEffect, useState } from 'react'
import { isMotionPreference, type MotionPreference } from '../../shared/ui-motion'

// Hover and click animations (Settings > UI). On by default. Kept like the theme: saved in
// localStorage and applied as data-ui-animations on <html> before first paint, so main.css turns
// the motion off in one place instead of every component asking.

const KEY = 'og-ui-animations'
/** Fired on window when the setting changes; `detail` is the new value. */
export const UI_ANIMATIONS_CHANGED = 'og:ui-animations-changed'
const CHANGED = UI_ANIMATIONS_CHANGED

export function uiAnimationsOn(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off'
  } catch {
    return true
  }
}

export function applyUiAnimations(): void {
  document.documentElement.dataset.uiAnimations = uiAnimationsOn() ? 'on' : 'off'
  sendMotionPreference(motionPreference())
}

// Animations (Settings > UI): every running animation, not only hover and click. Follows the OS
// until the user picks; main applies it to every window (see shared/ui-motion.ts).
const MOTION_KEY = 'og-motion'
const REDUCE_QUERY = '(prefers-reduced-motion: reduce)'

export function motionPreference(): MotionPreference {
  try {
    const saved = localStorage.getItem(MOTION_KEY)
    return isMotionPreference(saved) ? saved : 'system'
  } catch {
    return 'system'
  }
}

// While it follows the OS, main leaves the window's own prefers-reduced-motion alone.
function osReducesMotion(): boolean {
  return window.matchMedia(REDUCE_QUERY).matches
}

/** What the Animations switch shows: the saved choice, or the OS answer while it follows the OS. */
export function animationsOn(): boolean {
  const preference = motionPreference()
  if (preference === 'system') return !osReducesMotion()
  return preference === 'on'
}

/** While Animations follows the computer, calls `onChange` with the switch's new state each time the
 *  computer's reduced-motion setting changes. Returns the unsubscribe. */
export function watchSystemAnimations(onChange: (on: boolean) => void): () => void {
  const query = window.matchMedia(REDUCE_QUERY)
  const listener = (event: MediaQueryListEvent): void => {
    if (motionPreference() === 'system') onChange(!event.matches)
  }
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}

function sendMotionPreference(preference: MotionPreference): void {
  window.api.setMotionPreference(preference)
}

export function setAnimations(on: boolean): void {
  const preference: MotionPreference = on ? 'on' : 'off'
  try {
    localStorage.setItem(MOTION_KEY, preference)
  } catch {
    /* Main still applies it this session. */
  }
  sendMotionPreference(preference)
}

export function setUiAnimations(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off')
  } catch {
    /* The attribute below still changes this session. */
  }
  document.documentElement.dataset.uiAnimations = on ? 'on' : 'off'
  window.dispatchEvent(new CustomEvent<boolean>(CHANGED, { detail: on }))
}

/** For the few hover and press motions written in JS (motion/react whileHover, whileTap), which
 *  CSS cannot reach. */
export function useUiAnimations(): boolean {
  const [on, setOn] = useState(uiAnimationsOn)
  useEffect(() => {
    const handle = (event: Event): void => setOn((event as CustomEvent<boolean>).detail)
    window.addEventListener(CHANGED, handle)
    return () => window.removeEventListener(CHANGED, handle)
  }, [])
  return on
}
