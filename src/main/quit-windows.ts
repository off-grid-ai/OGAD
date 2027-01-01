import type { App, BrowserWindow } from 'electron'

type QuittingWindow = Pick<
  BrowserWindow,
  'hide' | 'isDestroyed' | 'isFullScreen' | 'setFullScreen' | 'on' | 'once'
>

/** Out of sight, not closed: its page still saves the reply it holds. */
function putAway(window: QuittingWindow): void {
  if (window.isDestroyed()) return
  // macOS leaves a black screen behind a full-screen window that is hidden.
  if (process.platform === 'darwin' && window.isFullScreen()) {
    window.once('leave-full-screen', () => putAway(window))
    window.setFullScreen(false)
    return
  }
  window.hide()
}

/**
 * Quitting saves replies and frees the engines first, which can take seconds. Every window goes out of sight
 * at once, and one that would show itself meanwhile (the companion does when the app's own window goes) stays away.
 */
export function hideWindowsForQuit(app: Pick<App, 'on'>, windows: readonly QuittingWindow[]): void {
  const keepAway = (window: QuittingWindow): void => {
    window.on('show', () => putAway(window))
  }
  app.on('browser-window-created', (_event, window) => keepAway(window))
  // Every one is watched before the first goes, as hiding one can show another.
  windows.filter((window) => !window.isDestroyed()).forEach(keepAway)
  windows.forEach(putAway)
}
