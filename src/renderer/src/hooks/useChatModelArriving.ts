import { useEffect, useState } from 'react'
import { chatModelArriving, type ArrivingDownload } from '../lib/chat-model-arriving'

// Not every window that hosts chat wires every model API, as useActiveModelSummary reads them.
type ArrivalApi = Partial<
  Pick<
    typeof window.api,
    'listDownloads' | 'getModelCatalog' | 'onModelDownloadProgress' | 'onModelInventoryChanged'
  >
>

/**
 * Whether a chat model is downloading, and a counter that moves when the installed models change
 * (so the active-model summary re-reads once the download lands).
 */
export function useChatModelArriving(): { arriving: boolean; inventoryRevision: number } {
  const [arriving, setArriving] = useState(false)
  const [inventoryRevision, setInventoryRevision] = useState(0)

  useEffect(() => {
    const api = window.api as ArrivalApi | undefined
    let live = true
    const read = async (): Promise<void> => {
      try {
        const downloads: ArrivingDownload[] = (await api?.listDownloads?.()) ?? []
        const running = downloads.some(
          (download) => download.status === 'downloading' || download.status === 'queued'
        )
        // The catalog says which download is a chat model; read it only when one is running.
        const catalog = running ? await api?.getModelCatalog?.() : undefined
        if (live) setArriving(chatModelArriving(downloads, catalog?.models ?? []))
      } catch {
        // Unknown is not arriving: the send goes through and reports what is wrong.
        if (live) setArriving(false)
      }
    }
    void read()
    // Progress arrives per chunk; its start and end are what matter, so a running download is read
    // at most every 2 s. The last event (completed, failed, cancelled) is always read, or a send
    // could wait for a model that already landed.
    let lastProgressRead = 0
    const offProgress = api?.onModelDownloadProgress?.((progress) => {
      const now = Date.now()
      if (progress.status === 'downloading' && now - lastProgressRead < 2_000) return
      lastProgressRead = now
      void read()
    })
    const offInventory = api?.onModelInventoryChanged?.(() => {
      setInventoryRevision((revision) => revision + 1)
      void read()
    })
    return () => {
      live = false
      offProgress?.()
      offInventory?.()
    }
  }, [])

  return { arriving, inventoryRevision }
}
