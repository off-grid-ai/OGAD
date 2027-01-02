// The chat model changed: another one was chosen, its picture file arrived, or chat moved to or from a server.
// Whoever writes that choice says so here, and every window reads it again. Nothing here holds the choice itself.
//
// A leaf module on purpose: the writers also run without Electron.

const listeners = new Set<() => void>()

export function onChatModelChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function chatModelChanged(): void {
  for (const listener of listeners) listener()
}
