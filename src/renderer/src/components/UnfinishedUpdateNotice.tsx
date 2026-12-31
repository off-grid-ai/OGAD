import { useEffect } from 'react'
import { useToast } from '../hooks/useToast'

interface InstallReport {
  version: string | null
  notInstalled?: boolean
}

/** Reopened on the old version after "Restart to update": says so. Settings keeps the full reason.
 *  The window can open before the updater is ready to answer, so it asks once and also listens. */
export function UnfinishedUpdateNotice(): null {
  const { showToast } = useToast()
  useEffect(() => {
    let told = false
    const tell = (report: InstallReport | null): void => {
      if (told || !report?.notInstalled || !report.version) return
      told = true
      showToast({
        message: `Version ${report.version} didn't install. Try again in Settings.`,
        tone: 'error',
        code: 'update_not_installed',
        durationMs: 15_000
      })
    }
    const stop = window.api.onUpdateDownloadProgress(tell)
    window.api
      .updateDownloadProgress()
      .then(tell)
      .catch(() => {})
    return stop
  }, [showToast])
  return null
}
