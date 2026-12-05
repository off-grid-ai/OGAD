import { useEffect } from 'react'

/** ⌘N / ⌘T on macOS, Ctrl+N / Ctrl+T on Windows and Linux. */
export function isNewChatShortcut(e: KeyboardEvent): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return false
  const key = e.key.toLowerCase()
  return key === 'n' || key === 't'
}

/** A new chat from any page. The Chat screen handles the keys itself (it knows which split pane
 *  is focused), so this acts only while another page is showing. */
export function useNewChatShortcut(onChatScreen: boolean, openNewChat: () => void): void {
  useEffect(() => {
    if (onChatScreen) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!isNewChatShortcut(e)) return
      e.preventDefault()
      openNewChat()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onChatScreen, openNewChat])
}
