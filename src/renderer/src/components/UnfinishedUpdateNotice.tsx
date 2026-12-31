import { useEffect } from 'react'
import { useToast } from '../hooks/useToast'

/** Reopened on the old version after "Restart to update": says so. Settings keeps the full reason. */
export function UnfinishedUpdateNotice(): null {
  const { showToast } = useToast()
  useEffect(() => {
    window.api
      .updateDownloadProgress()
      .then((progress: { status: string; version: string | null } | null) => {
        if (progress?.status === 'failed' && progress.version)
          showToast({
            message: `Version ${progress.version} didn't install. Try again in Settings.`,
            tone: 'error',
            code: 'update_not_installed',
            durationMs: 15_000
          })
      })
      .catch(() => {})
  }, [showToast])
  return null
}
