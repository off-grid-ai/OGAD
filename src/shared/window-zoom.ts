// Settings > UI > Size, Ctrl/Cmd + and -, Ctrl/Cmd + mouse wheel and the View menu all change one
// saved zoom level. Main owns it and gives it to every app window.

export const ZOOM_GET_CHANNEL = 'ui:zoom-get'
export const ZOOM_STEP_CHANNEL = 'ui:zoom-step'
export const ZOOM_CHANGED_CHANNEL = 'ui:zoom-changed'

/** One press of + or -, in Chromium zoom levels (each level is 20% larger). */
export const ZOOM_STEP = 0.5
export const ZOOM_MIN_LEVEL = -3
export const ZOOM_MAX_LEVEL = 5

/** A step direction: 1 larger, -1 smaller, 0 back to 100%. */
export type ZoomStep = -1 | 0 | 1

export function isZoomStep(value: unknown): value is ZoomStep {
  return value === -1 || value === 0 || value === 1
}

/** The level after one step, kept inside the range. */
export function steppedZoomLevel(level: number, step: ZoomStep): number {
  if (step === 0) return 0
  return Math.min(ZOOM_MAX_LEVEL, Math.max(ZOOM_MIN_LEVEL, level + step * ZOOM_STEP))
}

/** A saved level, or 0 when the setting holds anything else. */
export function savedZoomLevel(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(ZOOM_MAX_LEVEL, Math.max(ZOOM_MIN_LEVEL, value))
    : 0
}

/** How much larger a page is drawn at this level: 0 is 1. */
export const zoomFactor = (level: number): number => Math.pow(1.2, level)

/** The level as the percentage people read: 0 is 100%. */
export function zoomPercent(level: number): number {
  return Math.round(zoomFactor(level) * 100)
}
