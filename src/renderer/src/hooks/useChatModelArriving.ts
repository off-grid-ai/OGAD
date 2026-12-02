import { useEffect, useState } from 'react'
import { chatModelArriving } from '../lib/chat-model-arriving'

/**
 * Whether a chat model is downloading, and a counter that moves when the installed models change
 * (so the active-model summary re-reads once the download lands).
 */
export function useChatModelArriving(): { arriving: boolean; inventoryRevision: number } {
  const [arriving, setArriving] = useState(false)
  const [inventoryRevision, setInventoryRevision] = useState(0)

  useEffect(() => {
    let live = true
    const read = async (): Promise<void> => {
      try {
        const [downloads, catalog] = await Promise.all([
          window.api.listDownloads(),
          window.api.getModelCatalog()
        ])
        if (live) setArriving(chatModelArriving(downloads ?? [], catalog?.models ?? []))
      } catch {
        // Unknown is not arriving: the send goes through and reports what is wrong.
        if (live) setArriving(false)
      }
    }
    void read()
    // Progress arrives per chunk; its start and end are what matter, so read at most every 2 s.
    let lastProgressRead = 0
    const offProgress = window.api.onModelDownloadProgress(() => {
      const now = Date.now()
      if (now - lastProgressRead < 2_000) return
      lastProgressRead = now
      void read()
    })
    const offInventory = window.api.onModelInventoryChanged(() => {
      setInventoryRevision((revision) => revision + 1)
      void read()
    })
    return () => {
      live = false
      offProgress()
      offInventory()
    }
  }, [])

  return { arriving, inventoryRevision }
}
