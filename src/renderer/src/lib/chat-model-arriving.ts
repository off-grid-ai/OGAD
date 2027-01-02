/**
 * A chat model is on its way: one is downloading or queued, and nothing chats yet.
 *
 * A message sent then waits in the queue and goes when the model lands, as on the phone. Before,
 * desktop answered at once with "No chat model yet. Get a model." while the model it had just
 * started was 23% down (hand test 2 Dec 2026, B1).
 */
export interface ArrivingDownload {
  modelId: string
  status?: 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled'
  /** A quit cut it off, and it starts again by itself when the app is open again. */
  carriesOn?: boolean
  /** The name main resolved for `modelId`. */
  modelName?: string
  percent?: number
  downloadedBytes?: number
  totalBytes?: number
  bytesPerSecond?: number
  waiting?: string
}

export interface ArrivingCatalogEntry {
  id: string
  kind?: string
}

/** Downloading, in the queue, or about to carry on after a quit. */
export function onItsWay(download: ArrivingDownload): boolean {
  return (
    download.status === 'downloading' || download.status === 'queued' || Boolean(download.carriesOn)
  )
}

/** The chat models on their way right now. */
export function arrivingChatModelIds(
  downloads: readonly ArrivingDownload[],
  catalog: readonly ArrivingCatalogEntry[]
): string[] {
  const kindOf = new Map(catalog.map((model) => [model.id, model.kind]))
  return downloads
    .filter((download) => {
      if (!onItsWay(download)) return false
      const kind = kindOf.get(download.modelId)
      return kind === undefined || kind === 'text' || kind === 'vision'
    })
    .map((download) => download.modelId)
}

/** The chat model whose download to show: the one receiving, else the next in line. */
export function arrivingChatModel(
  downloads: readonly ArrivingDownload[],
  catalog: readonly ArrivingCatalogEntry[]
): ArrivingDownload | null {
  const ids = arrivingChatModelIds(downloads, catalog)
  const arriving = downloads.filter((download) => ids.includes(download.modelId))
  return arriving.find((download) => download.status === 'downloading') ?? arriving[0] ?? null
}

export function chatModelArriving(
  downloads: readonly ArrivingDownload[],
  catalog: readonly ArrivingCatalogEntry[]
): boolean {
  return arrivingChatModelIds(downloads, catalog).length > 0
}
