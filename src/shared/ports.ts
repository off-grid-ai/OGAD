// Canonical engine ports - single source of truth for the loopback services.
// Change a port here and every site follows; do not re-hardcode these literals.
//
//   LLAMA_SERVER_PORT - bundled llama-server (chat/vision/embeddings upstream)
//   GATEWAY_HOST      - how a client ADDRESSES the gateway (URLs, docs, CSP origin)
//   GATEWAY_BIND_HOST - what the gateway LISTENS on. Not the same question: you cannot
//                       fetch http://0.0.0.0:7878, so the two must stay separate.
//   GATEWAY_PORT      - OpenAI-compatible gateway (proxies to llama-server)
//   MEDIA_PORT        - loopback media server (meeting recordings, uploads)
//
// Pure constants, no imports, so both the main process and the renderer can
// import this without pulling in Electron/Node.

export const LLAMA_SERVER_PORT = 8439
/**
 * How far an unpackaged run on a throwaway profile (OFFGRID_USER_DATA) moves its ports when it
 * names none. The fixed ports belong to the person's own app: the browser extension and phones
 * look for Desktop on GATEWAY_PORT, and a test copy there asked them to pair with it.
 */
export const ISOLATED_PORT_OFFSET = 10000
export const GATEWAY_HOST = '127.0.0.1'

/**
 * Every interface, so a phone on the same LAN can reach this Mac's models: Off Grid AI Mobile
 * scans the subnet for :7878 and a loopback-only listener is invisible to it. That path
 * worked until the gateway was bound to loopback, and this restores it.
 *
 * The gateway supports optional API keys for model routes. Without them, any peer can use
 * models. MCP keeps its separate action credentials. The route-level localhost guards (settings mutations) are what keep
 * the sensitive surfaces closed; they do not depend on the bind address.
 */
export const GATEWAY_BIND_HOST = '0.0.0.0'
/**
 * The app setting that says whether other devices may use the gateway. On (the default) binds
 * GATEWAY_BIND_HOST, so a phone on the same network finds it; off binds GATEWAY_HOST only, so
 * nothing outside this computer can connect. The app, the browser extension and local tools
 * reach the gateway on loopback either way.
 */
export const GATEWAY_ON_NETWORK_SETTING = 'gatewayOnNetwork'
export const GATEWAY_PORT = 7878
/** The gateway port of an unpackaged run on a throwaway profile that names no port. */
export const ISOLATED_GATEWAY_PORT = GATEWAY_PORT + ISOLATED_PORT_OFFSET
export const MEDIA_PORT = 7879
/** How many ports from MEDIA_PORT upward the media server may bind when MEDIA_PORT is taken (for
 *  example by a second instance). The renderer's build-time CSP admits exactly this window. */
export const MEDIA_PORT_RANGE = 20

/** Every origin the loopback media server can serve from. */
export function mediaOrigins(): string[] {
  return Array.from({ length: MEDIA_PORT_RANGE }, (_, i) => `http://127.0.0.1:${MEDIA_PORT + i}`)
}
