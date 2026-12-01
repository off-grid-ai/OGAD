import { useEffect, useRef, useState } from 'react'
import type { ThinkingSupport } from '@offgrid/models'
import { LLM_SETTINGS_INVALIDATED_EVENT } from '@renderer/lib/settings-invalidation'

/** How the active text model takes thinking, re-read whenever the model or its settings change.
 *  Null until known. */
export function useThinkingSupport(): ThinkingSupport | null {
  const [support, setSupport] = useState<ThinkingSupport | null>(null)
  // Each request takes a number; only the newest one's answer (or failure) is applied.
  const latest = useRef(0)
  useEffect(() => {
    const refresh = (): void => {
      const mine = ++latest.current
      const apply = (next: ThinkingSupport): void => {
        if (mine === latest.current) setSupport(next)
      }
      void Promise.resolve((window.api as Partial<typeof window.api>).getThinkingSupport?.())
        .then((next) => apply(next ?? { kind: 'budget' }))
        .catch(() => apply({ kind: 'budget' }))
    }
    refresh()
    window.addEventListener(LLM_SETTINGS_INVALIDATED_EVENT, refresh)
    return () => {
      latest.current++
      window.removeEventListener(LLM_SETTINGS_INVALIDATED_EVENT, refresh)
    }
  }, [])
  return support
}
