// Files and terminal settings in the renderer: the live settings and the names of the ask modes,
// shared by the composer chip and Settings.

import { useEffect, useState } from 'react'
import type { PermissionMode, WorkspaceSettings } from '@offgrid/workspace'

export const MODE_LABELS: Record<PermissionMode, { title: string; detail: string }> = {
  ask_all: { title: 'Ask for everything', detail: 'Every change and every command asks.' },
  ask_changes: {
    title: 'Ask before changes',
    detail: 'Looking runs freely. Changes and commands ask.'
  },
  auto_folders: {
    title: 'Auto in folders',
    detail: 'Changes in your folders run. Unsafe commands still ask.'
  }
}

export function useWorkspaceSettings(): [WorkspaceSettings | null, (s: WorkspaceSettings) => void] {
  const [settings, setSettings] = useState<WorkspaceSettings | null>(null)
  useEffect(() => {
    let live = true
    // No answer (main not ready, or a test bridge without files and terminal) leaves the controls hidden.
    window.api.workspace
      ?.getSettings()
      .then((s) => live && setSettings(s))
      .catch(() => undefined)
    const off = window.api.workspace?.onSettingsChanged((s) => setSettings(s))
    return () => {
      live = false
      off?.()
    }
  }, [])
  return [settings, setSettings]
}
