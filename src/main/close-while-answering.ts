import type { BrowserWindow } from 'electron'
import { activeChatStreamSnapshots, repliesSaved } from './chat-stream-state'

type ClosingWindow = Pick<BrowserWindow, 'on' | 'hide' | 'close' | 'isVisible' | 'isDestroyed'>

export interface CloseWhileAnswering {
  /** The app has done its own tidying up and is closing its windows: nothing holds them now. */
  leaving: () => boolean
  /** Closing this window ends the app, as no other window is open. */
  lastWindow: () => boolean
  quit: () => void
}

/**
 * The window writes a chat's reply down when it ends, so a window closed in the middle of one took the
 * half-written answer with it. It goes out of sight at once and closes when the reply is saved.
 * Quitting already ends and saves replies, so the last window asks for that.
 */
export function saveRepliesBeforeClosing(
  window: ClosingWindow,
  { leaving, lastWindow, quit }: CloseWhileAnswering
): void {
  window.on('close', (event) => {
    if (leaving() || activeChatStreamSnapshots().length === 0) return
    event.preventDefault()
    window.hide()
    if (lastWindow()) {
      quit()
      return
    }
    void repliesSaved(Number.POSITIVE_INFINITY).then(() => {
      // Opened again meanwhile: it stays.
      if (!window.isDestroyed() && !window.isVisible()) window.close()
    })
  })
}
