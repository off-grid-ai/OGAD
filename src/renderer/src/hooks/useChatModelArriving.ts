import { useEffect, useState } from 'react'
import {
  arrivingChatModel,
  arrivingChatModelIds,
  onItsWay,
  type ArrivingDownload
} from '../lib/chat-model-arriving'

// Not every window that hosts chat wires every model API, as useActiveModelSummary reads them.
type ArrivalApi = Partial<
  Pick<
    typeof window.api,
    | 'listDownloads'
    | 'getModelCatalog'
    | 'onModelDownloadProgress'
    | 'onModelInventoryChanged'
    | 'onChatHealthChanged'
  >
>

/** How long a landed download may take to become the active chat model before a waiting send goes. */
const ACTIVATION_GRACE_MS = 15_000

/**
 * Whether a chat model is on its way: downloading, landed and about to be made active, or starting.
 * `read` turns true once the downloads were looked at; before that, `arriving` says nothing yet.
 * `download` is that model's own download as the download list has it, so it also shows one that
 * carries on after a quit, or that was started on the Models page.
 * The counter moves when the installed models or the chat engine change, so the active-model
 * summary re-reads the moment the model becomes active.
 */
export function useChatModelArriving(): {
  arriving: boolean
  download: ArrivingDownload | null
  read: boolean
  inventoryRevision: number
} {
  const [downloading, setDownloading] = useState<boolean>()
  const [download, setDownload] = useState<ArrivingDownload | null>(null)
  const [settling, setSettling] = useState(false)
  const [starting, setStarting] = useState(false)
  const [inventoryRevision, setInventoryRevision] = useState(0)

  useEffect(() => {
    const api = window.api as ArrivalApi | undefined
    let live = true
    let previouslyArriving: string[] = []
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    // Reads overlap when events arrive close together; only the newest one may set the state, or a
    // slow read that saw "downloading" could land after "completed" and hold the queue for good.
    let latestRead = 0
    const read = async (): Promise<void> => {
      const readId = ++latestRead
      try {
        const downloads: ArrivingDownload[] = (await api?.listDownloads?.()) ?? []
        const running = downloads.some(onItsWay)
        // The catalog says which download is a chat model; read it only when one is running.
        const catalog = running ? await api?.getModelCatalog?.() : undefined
        const arrivingIds = arrivingChatModelIds(downloads, catalog?.models ?? [])
        const now = arrivingIds.length > 0
        if (!live || readId !== latestRead) return
        // A chat model that just landed is made active a moment later; a send keeps waiting for that.
        // A download that failed or was cancelled landed nothing, so the send goes at once.
        const landed = downloads.some(
          (download) =>
            download.status === 'completed' && previouslyArriving.includes(download.modelId)
        )
        if (!now && landed) {
          setSettling(true)
          clearTimeout(graceTimer)
          graceTimer = setTimeout(() => {
            if (live) setSettling(false)
          }, ACTIVATION_GRACE_MS)
        }
        previouslyArriving = arrivingIds
        setDownloading(now)
        setDownload(arrivingChatModel(downloads, catalog?.models ?? []))
      } catch {
        // Unknown is not arriving: the send goes through and reports what is wrong.
        if (!live || readId !== latestRead) return
        setDownloading(false)
        setDownload(null)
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
    // The engine starting means a model was made active; ready or failed ends the wait either way.
    const offHealth = api?.onChatHealthChanged?.((health) => {
      setStarting(health.status === 'starting')
      if (health.status !== 'starting') setSettling(false)
      setInventoryRevision((revision) => revision + 1)
    })
    return () => {
      live = false
      clearTimeout(graceTimer)
      offProgress?.()
      offInventory?.()
      offHealth?.()
    }
  }, [])

  return {
    arriving: Boolean(downloading) || settling || starting,
    download,
    read: downloading !== undefined,
    inventoryRevision
  }
}
