// Settings > UI > Animations. Follows the OS reduced-motion setting until the user picks on or
// off. Main applies the choice to every app window as the page's prefers-reduced-motion, so CSS,
// motion/react and operator-ui (the breathing field, pulses, shimmer) all stop or play together.

export type MotionPreference = 'system' | 'on' | 'off'

export const UI_MOTION_CHANNEL = 'ui:motion-preference'

export function isMotionPreference(value: unknown): value is MotionPreference {
  return value === 'system' || value === 'on' || value === 'off'
}

/** The prefers-reduced-motion value a window is given: '' keeps the OS answer. */
export function emulatedReducedMotion(
  preference: MotionPreference
): '' | 'reduce' | 'no-preference' {
  if (preference === 'off') return 'reduce'
  if (preference === 'on') return 'no-preference'
  return ''
}
