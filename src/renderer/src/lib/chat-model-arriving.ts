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

export function chatModelArriving(
  downloads: readonly ArrivingDownload[],
  catalog: readonly ArrivingCatalogEntry[]
): boolean {
  const kindOf = new Map(catalog.map((model) => [model.id, model.kind]))
  return downloads.some((download) => {
    if (download.status !== 'downloading' && download.status !== 'queued') return false
    const kind = kindOf.get(download.modelId)
    return kind === undefined || kind === 'text' || kind === 'vision'
  })
}
