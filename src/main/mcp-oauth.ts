// MCP OAuth — the flow that makes hosted connectors (Notion, Linear, Jira,
// GitHub, …) actually authorize. Implements the SDK's OAuthClientProvider backed
// by the encrypted secret store (tokens/client-registration in Keychain), opens
// the system browser for consent, and catches the redirect on a localhost
// loopback. Uses PKCE + dynamic client registration (no per-provider client_id
// to pre-bake). Tokens auto-refresh via the SDK on later calls.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { app, shell } from 'electron'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { getSecret, setSecret, deleteSecret } from './secrets'
import { OAuthLoopbackServer } from './mcp-oauth-loopback'
import { MCP_OAUTH_REDIRECT_PORT } from '../shared/mcp-oauth-callback'
import { beginOAuthAuthorization, watchOAuthCancellation } from './mcp-oauth-cancellation'
import { OAuthPkceVerifier, type OAuthCredentialScope } from './mcp-oauth-pkce'

// The Off Grid AI brand mark, served by the loopback at /oglogo.png so the consent
// success page (and its favicon) show the real logo instead of a generic glyph.
let logoCache: Buffer | null = null
function logoBytes(): Buffer | null {
  if (logoCache) return logoCache
  for (const c of [
    path.join(process.resourcesPath, 'icon.png'),
    path.join(app.getAppPath(), 'resources', 'icon.png'),
    path.join(process.cwd(), 'resources', 'icon.png')
  ]) {
    try {
      if (c && fs.existsSync(c)) {
        logoCache = fs.readFileSync(c)
        return logoCache
      }
    } catch {
      /* ignore */
    }
  }
  return null
}

// A pre-registered OAuth client to use INSTEAD of dynamic client registration, for a service
// with no DCR: Google (our client, pinned to a least-privilege read scope + offline access for a
// refresh token) and Slack (the person's own Slack app, no scope pinned).
export interface StaticOAuthClient {
  client_id: string
  client_secret?: string
  scope?: string
}

export interface OffGridOAuthClientProvider extends OAuthClientProvider {
  getCodePromise(): Promise<string>
  invalidateCredentials(scope: OAuthCredentialScope): void
}

export function makeOAuthProvider(
  connectorId: number,
  fixedClient?: StaticOAuthClient,
  interactive = true,
  throwIfCancelled = watchOAuthCancellation(connectorId)
): OffGridOAuthClientProvider {
  const skey = (k: string): string => `connector:${connectorId}:oauth:${k}`
  const loadJson = <T>(k: string): T | undefined => {
    const v = getSecret(skey(k))
    return v ? (JSON.parse(v) as T) : undefined
  }
  // Set when redirectToAuthorization runs (during connect, before it throws), so
  // the caller can await the code routed back to us by `state`.
  let pendingCode: Promise<string> | null = null
  const pkce = new OAuthPkceVerifier()

  const clearLegacyVerifier = (): void => deleteSecret(skey('verifier'))

  return {
    getCodePromise(): Promise<string> {
      if (pendingCode === null) throw new Error('no pending authorization')
      return pendingCode
    },
    get redirectUrl(): string {
      return oauthLoopback.redirectUrl
    },
    get clientMetadata() {
      return {
        client_name: 'Off Grid AI Desktop',
        redirect_uris: [oauthLoopback.redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        // Google Desktop clients send the secret on token exchange; DCR uses none.
        token_endpoint_auth_method: fixedClient?.client_secret ? 'client_secret_post' : 'none',
        ...(fixedClient?.scope ? { scope: fixedClient.scope } : {})
      }
    },
    state(): string {
      return crypto.randomBytes(16).toString('hex')
    },
    clientInformation() {
      // Static (Google) client → skip DCR; otherwise use the registered one.
      if (fixedClient)
        return {
          client_id: fixedClient.client_id,
          ...(fixedClient.client_secret ? { client_secret: fixedClient.client_secret } : {})
        }
      return loadJson('client')
    },
    saveClientInformation(info: unknown): void {
      if (fixedClient) return // fixed client — nothing to persist
      throwIfCancelled()
      setSecret(skey('client'), JSON.stringify(info))
    },
    tokens() {
      return loadJson('tokens')
    },
    saveTokens(t: unknown): void {
      // Cancelled, removed or pointed elsewhere while the code was exchanged: nothing is kept.
      throwIfCancelled()
      if (!setSecret(skey('tokens'), JSON.stringify(t))) {
        throw new Error(
          'Signed in, but this computer could not store the sign-in securely. Try again.'
        )
      }
      pendingCode = null
      pkce.complete()
      clearLegacyVerifier()
    },
    saveCodeVerifier(v: string): void {
      // The verifier belongs to this one browser attempt. Keeping it in the provider instance
      // prevents a cancelled or superseded attempt from deleting another attempt's verifier.
      pkce.save(v)
      clearLegacyVerifier()
    },
    codeVerifier(): string {
      return pkce.read()
    },
    async redirectToAuthorization(url: URL): Promise<void> {
      // Background (non-interactive) connects must NEVER pop a login — if the
      // saved token is stale, the sync just fails quietly and the user can
      // reconnect from the UI. Only interactive connects open the browser.
      if (!interactive) return
      if (fixedClient?.scope && url.hostname === 'accounts.google.com') {
        // Google needs these for a refresh token, and we pin the scope so we
        // only ever request the least-privilege read scope (not every scope the
        // MCP server advertises, which would exceed the consent screen).
        url.searchParams.set('access_type', 'offline')
        url.searchParams.set('prompt', 'consent select_account')
        url.searchParams.set('scope', fixedClient.scope)
      }
      // Register for the redirect (keyed by state) BEFORE opening the browser, so
      // even an instant skip-consent redirect is caught by the persistent server.
      const state = url.searchParams.get('state')
      if (!state) throw new Error('OAuth authorization URL is missing state')
      await oauthLoopback.start()
      // Cancelled while the service was being contacted: no browser page to open or wait for.
      throwIfCancelled()
      pendingCode = oauthLoopback.awaitCode(state)
      const finishAuthorization = beginOAuthAuthorization(connectorId, (error) =>
        oauthLoopback.cancel(state, error)
      )
      void pendingCode.then(finishAuthorization, () => {
        pkce.cancel()
        finishAuthorization()
      })
      try {
        await shell.openExternal(url.toString())
      } catch (error) {
        oauthLoopback.cancel(state, new Error('Unable to open OAuth authorization URL'))
        throw error
      }
    },
    invalidateCredentials(scope: OAuthCredentialScope): void {
      if (scope === 'all' || scope === 'tokens') deleteSecret(skey('tokens'))
      if (scope === 'all' || scope === 'client') deleteSecret(skey('client'))
      // The SDK retries invalid_client and unauthorized_client with the same authorization code.
      // Preserve the active in-memory verifier for that retry so the real provider error remains
      // visible. Explicit verifier invalidation and inactive cleanup still remove it.
      pkce.invalidate(scope)
      if (scope === 'all' || scope === 'verifier') clearLegacyVerifier()
    }
  }
}

/** True if we already hold tokens for this connector (so connect is silent). */
export function hasOAuthTokens(connectorId: number): boolean {
  return !!getSecret(`connector:${connectorId}:oauth:tokens`)
}

const SUCCESS_HTML = (err: string | null): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Off Grid AI Desktop</title><link rel="icon" type="image/png" href="/oglogo.png"></head><body style="font-family:Menlo,ui-monospace,monospace;background:#0a0a0a;color:#e5e5e5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><img src="/oglogo.png" alt="Off Grid AI" width="80" height="80" style="border-radius:16px;margin:0 auto 24px;display:block"><h2 style="color:#34D399;font-weight:500">${err ? 'Authorization failed' : 'Connected to Off Grid AI'}</h2><p style="color:#737373">You can close this tab and return to the app.</p></div></body></html>`

// ONE persistent loopback server for the whole app lifetime. The server owns
// exact state admission, expiry, one-time consumption, and concurrent routing.
const oauthLoopback = new OAuthLoopbackServer({
  port: MCP_OAUTH_REDIRECT_PORT,
  renderCompletionPage: SUCCESS_HTML,
  logoBytes,
  onError: (error) => console.error('[oauth] loopback error', error),
  // eslint-disable-next-line no-console -- listener readiness is an operational lifecycle event
  onListening: (port) => console.log('[oauth] loopback listening on', port)
})

export function ensureLoopback(): void {
  void oauthLoopback.start().catch(() => {
    // The server logs its actionable startup error through the shared owner.
  })
}
