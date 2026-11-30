import { useEffect, useState } from 'react'
import type { ThinkingSupport } from '@offgrid/models'
import { LLM_SETTINGS_INVALIDATED_EVENT } from '@renderer/lib/settings-invalidation'

/** How the active text model takes thinking, re-read whenever the model or its settings change.
 *  Null until known. */
export function useThinkingSupport(): ThinkingSupport | null {
  const [support, setSupport] = useState<ThinkingSupport | null>(null)
  useEffect(() => {
    const refresh = (): void => {
      void Promise.resolve((window.api as Partial<typeof window.api>).getThinkingSupport?.())
        .then((next) => setSupport(next ?? { kind: 'budget' }))
        .catch(() => setSupport({ kind: 'budget' }))
    }
    refresh()
    window.addEventListener(LLM_SETTINGS_INVALIDATED_EVENT, refresh)
    return () => window.removeEventListener(LLM_SETTINGS_INVALIDATED_EVENT, refresh)
  }, [])
  return support
}
