/**
 * Cancelling a sign-in before its browser page opens, over the real connector database and a real
 * server on this machine that asks for OAuth: metadata, app registration, then the browser page.
 */
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

const { TMP_DIR, opened } = vi.hoisted(() => ({
  TMP_DIR: `${process.env.TMPDIR ?? '/tmp'}/offgrid-mcp-cancel-${process.pid}`,
  opened: [] as string[]
}))

vi.mock('electron', () => ({
  app: { getPath: () => TMP_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  shell: { openExternal: async (url: string) => void opened.push(url) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`sealed:${value}`),
    decryptString: (value: Buffer) => value.toString().slice('sealed:'.length)
  }
}))

import { addConnector, removeConnector, testConnector } from '../mcp'
import { hasOAuthTokens } from '../mcp-oauth'

let server: http.Server
let address = ''
/** Set once the app asks for the tokens; calling it answers with them. */
let giveTokens: (() => void) | undefined

function answer(req: http.IncomingMessage, res: http.ServerResponse): void {
  const json = (body: unknown, status = 200): void => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }
  if (req.url?.startsWith('/.well-known/oauth-protected-resource')) {
    json({ resource: `${address}/mcp`, authorization_servers: [address] })
  } else if (req.url?.startsWith('/.well-known/oauth-authorization-server')) {
    json({
      issuer: address,
      authorization_endpoint: `${address}/authorize`,
      token_endpoint: `${address}/token`,
      registration_endpoint: `${address}/register`,
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256']
    })
  } else if (req.url === '/register') {
    let body = ''
    req.on('data', (part) => (body += part))
    req.on('end', () => json({ ...JSON.parse(body), client_id: 'made-up-client' }, 201))
  } else if (req.url === '/token') {
    giveTokens = () => json({ access_token: 'made-up-token', token_type: 'Bearer' })
  } else res.writeHead(401).end('unauthorized')
}

beforeAll(async () => {
  fs.mkdirSync(TMP_DIR, { recursive: true })
  server = http.createServer(answer)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(TMP_DIR, { recursive: true, force: true })
})

const add = (): number => addConnector({ name: 'Notes', transport: 'http', url: `${address}/mcp` })

it('opens no browser page for a sign-in cancelled the moment it began', async () => {
  // Left alone, the same server does send the person to the browser.
  const kept = add()
  const signingIn = testConnector(kept)
  await vi.waitFor(() => expect(opened).toHaveLength(1), { timeout: 5000 })
  removeConnector(kept)
  await expect(signingIn).resolves.toMatchObject({ ok: false, error: 'Authorization cancelled' })

  const id = add()
  const attempt = testConnector(id)
  removeConnector(id)
  await expect(attempt).resolves.toMatchObject({ ok: false, error: 'Authorization cancelled' })
  expect(opened).toHaveLength(1)
})

it('keeps no sign-in when it is cancelled while the tokens are on their way', async () => {
  const id = add()
  const before = opened.length
  const attempt = testConnector(id)
  await vi.waitFor(() => expect(opened).toHaveLength(before + 1), { timeout: 5000 })
  const page = new URL(opened[before]!)
  const callback = new URL(page.searchParams.get('redirect_uri')!)
  callback.searchParams.set('code', 'made-up-code')
  callback.searchParams.set('state', page.searchParams.get('state')!)
  await fetch(callback)
  await vi.waitFor(() => expect(giveTokens).toBeDefined(), { timeout: 5000 })

  removeConnector(id)
  giveTokens!()
  await expect(attempt).resolves.toMatchObject({ ok: false, error: 'Authorization cancelled' })
  expect(hasOAuthTokens(id)).toBe(false)
})
