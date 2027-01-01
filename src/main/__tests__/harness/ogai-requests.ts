// What OGAI-E was asked, and how it answered, as Node's own HTTP server reports it. The app reaches OGAI-E with a fetch
// that waits for long work, so a stand-in for the global fetch never sees these requests.
import diagnostics from 'node:diagnostics_channel'
import type http from 'node:http'

export interface OgaiRequestSeen {
  body: string
  /** Once it has answered. */
  status?: number
}

/** The requests to one path from now on, filled in as they come. */
export function requestsTo(route: string): OgaiRequestSeen[] {
  const seen: OgaiRequestSeen[] = []
  diagnostics.subscribe('http.server.request.start', (message) => {
    const { request, response } = message as {
      request: http.IncomingMessage
      response: http.ServerResponse
    }
    if (request.url !== route) return
    const one: OgaiRequestSeen = { body: '' }
    seen.push(one)
    // Paused, so the server still reads the body itself.
    request.on('data', (chunk) => (one.body += String(chunk))).pause()
    response.on('finish', () => (one.status = response.statusCode))
  })
  return seen
}
