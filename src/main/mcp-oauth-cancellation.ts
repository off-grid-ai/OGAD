type CancelPendingAuthorization = (error: Error) => void

interface PendingAuthorization {
  token: symbol
  cancel: CancelPendingAuthorization
}

const pendingByConnector = new Map<number, PendingAuthorization>()
const cancellationsByConnector = new Map<number, number>()

/**
 * Watch for a cancel that lands before the browser page is registered, while the service is still
 * being contacted. The returned check throws once the connector was cancelled after this call.
 */
export function watchOAuthCancellation(connectorId: number): () => void {
  const seen = cancellationsByConnector.get(connectorId) ?? 0
  return () => {
    if ((cancellationsByConnector.get(connectorId) ?? 0) !== seen) {
      throw new Error('Authorization cancelled')
    }
  }
}

/**
 * Register one pending browser authorization for a connector. A new attempt replaces and cancels
 * an older attempt for the same connector. The returned function clears only this registration.
 */
export function beginOAuthAuthorization(
  connectorId: number,
  cancel: CancelPendingAuthorization
): () => void {
  pendingByConnector
    .get(connectorId)
    ?.cancel(new Error('Authorization superseded by a newer request'))

  const token = Symbol(`connector:${connectorId}:oauth`)
  pendingByConnector.set(connectorId, { token, cancel })

  return () => {
    if (pendingByConnector.get(connectorId)?.token === token) {
      pendingByConnector.delete(connectorId)
    }
  }
}

/** Cancel the pending browser authorization for one connector, if it has one. */
export function cancelOAuthAuthorization(connectorId: number): boolean {
  cancellationsByConnector.set(connectorId, (cancellationsByConnector.get(connectorId) ?? 0) + 1)
  const pending = pendingByConnector.get(connectorId)
  if (!pending) return false
  pendingByConnector.delete(connectorId)
  pending.cancel(new Error('Authorization cancelled'))
  return true
}
