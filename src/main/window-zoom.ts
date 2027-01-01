import { app, BrowserWindow, ipcMain } from 'electron'
import { getSetting, saveSetting } from './database'
import { countInteraction } from './analytics'
import {
  isZoomStep,
  savedZoomLevel,
  steppedZoomLevel,
  zoomFactor,
  ZOOM_CHANGED_CHANNEL,
  ZOOM_GET_CHANNEL,
  ZOOM_STEP_CHANNEL,
  type ZoomStep
} from '../shared/window-zoom'

// Chromium keeps one zoom level per origin, and every app window (main, clip popup, AI activity,
// dictation) shares the app's origin. A window that loads at 100% therefore set the main window
// back to 100% too: the size "reset itself" on Alt+Tab or a page change. Every app window now
// loads at the saved level, so they all agree. The in-app browser's pages are WebContentsViews,
// not BrowserWindows, and keep their own zoom.

const SETTING = 'windowZoomLevel'

function currentLevel(): number {
  return savedZoomLevel(getSetting<unknown>(SETTING, 0))
}

/**
 * How much larger than its CSS pixels every app window is drawn. Ask here, never a window's own getZoomFactor():
 * Electron answers 1 after an in-page move (Settings to Tasks) while the page is still drawn zoomed.
 */
export const windowZoomFactor = (): number => zoomFactor(currentLevel())

function applyTo(win: BrowserWindow, level: number): void {
  if (win.isDestroyed()) return
  win.webContents.setZoomLevel(level)
  win.webContents.send(ZOOM_CHANGED_CHANNEL, level)
}

/** Change the saved level and show it in every app window. */
export function stepWindowZoom(step: ZoomStep): number {
  const level = steppedZoomLevel(currentLevel(), step)
  countInteraction('shortcuts', step > 0 ? 'zoom_in' : step < 0 ? 'zoom_out' : 'zoom_reset')
  saveSetting(SETTING, level)
  for (const win of BrowserWindow.getAllWindows()) applyTo(win, level)
  return level
}

/** The zoom step a key press asks for, or null. Cmd on macOS, Ctrl elsewhere. */
export function zoomStepForKey(input: Electron.Input): ZoomStep | null {
  const commandModifier =
    process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta
  if (input.type !== 'keyDown' || !commandModifier || input.alt) return null
  // Equal is the + key (Shift+= on most layouts); NumpadAdd/Subtract are the keypad keys.
  if (input.code === 'Equal' || input.code === 'NumpadAdd') return 1
  if (input.code === 'Minus' || input.code === 'NumpadSubtract') return -1
  if (input.code === 'Digit0' || input.code === 'Numpad0') return 0
  return null
}

function watch(win: BrowserWindow): void {
  const contents = win.webContents
  // Pinch zoom stays off; the saved level comes back after every load.
  contents.on('did-finish-load', () => {
    contents.setZoomLevel(currentLevel())
    contents.setVisualZoomLevelLimits(1, 1).catch(() => {})
  })
  // Ctrl + mouse wheel on Windows and Linux: Chromium reports the direction and leaves the zoom to
  // the app. macOS reports nothing, so its Cmd + wheel comes from the renderer (lib/wheel-zoom.ts).
  contents.on('zoom-changed', (_event, direction) => {
    stepWindowZoom(direction === 'in' ? 1 : -1)
  })
  contents.on('before-input-event', (event, input) => {
    const step = zoomStepForKey(input)
    if (step === null) return
    event.preventDefault()
    stepWindowZoom(step)
  })
}

export function setupWindowZoom(): void {
  ipcMain.handle(ZOOM_GET_CHANNEL, () => currentLevel())
  ipcMain.handle(ZOOM_STEP_CHANNEL, (_event, step: unknown) =>
    isZoomStep(step) ? stepWindowZoom(step) : currentLevel()
  )
  for (const win of BrowserWindow.getAllWindows()) watch(win)
  app.on('browser-window-created', (_event, win) => watch(win))
}
