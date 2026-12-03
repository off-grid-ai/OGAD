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
}

export interface ArrivingCatalogEntry {
  id: string
  kind?: string
}

/** The chat models downloading or queued right now. */
export function arrivingChatModelIds(
  downloads: readonly ArrivingDownload[],
  catalog: readonly ArrivingCatalogEntry[]
): string[] {
  const kindOf = new Map(catalog.map((model) => [model.id, model.kind]))
  return downloads
    .filter((download) => {
      if (download.status !== 'downloading' && download.status !== 'queued') return false
      const kind = kindOf.get(download.modelId)
      return kind === undefined || kind === 'text' || kind === 'vision'
    })
    .map((download) => download.modelId)
}

export function chatModelArriving(
  downloads: readonly ArrivingDownload[],
  catalog: readonly ArrivingCatalogEntry[]
): boolean {
  return arrivingChatModelIds(downloads, catalog).length > 0
}
