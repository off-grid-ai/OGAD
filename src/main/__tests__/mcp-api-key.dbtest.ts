/**
 * A connector that signs in with an API key, over the real connector database and secret store and
 * a real MCP server on this machine that refuses every request without the key.
 */
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

const { TMP_DIR, opened } = vi.hoisted(() => ({
  TMP_DIR: `${process.env.TMPDIR ?? '/tmp'}/offgrid-mcp-key-${process.pid}`,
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

import {
  addConnector,
  connectorApiKeyHeader,
  fetchTools,
  listConnectors,
  setConnectorApiKey,
  testConnector,
  updateConnector
} from '../mcp'

let server: http.Server
let address = ''
let accepts: { header: string; value: string }
const elsewhere: string[] = []

async function answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.url === '/elsewhere') elsewhere.push(String(req.headers['x-api-key']))
  if (req.url === '/moved') {
    res.writeHead(307, { location: '/elsewhere' }).end()
    return
  }
  if (req.headers[accepts.header] !== accepts.value) {
    res.writeHead(401).end('unauthorized')
    return
  }
  const mcp = new McpServer({ name: 'Notes', version: '1.0.0' })
  mcp.registerTool('search_notes', { description: 'Search notes' }, async () => ({ content: [] }))
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  await mcp.connect(transport)
  await transport.handleRequest(req, res)
}

beforeAll(async () => {
  fs.mkdirSync(TMP_DIR, { recursive: true })
  server = http.createServer((req, res) => void answer(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(TMP_DIR, { recursive: true, force: true })
})

beforeEach(() => {
  opened.length = 0
  elsewhere.length = 0
})

const add = (url = `${address}/mcp`): number =>
  addConnector({ name: 'Notes', transport: 'http', url })
const row = (id: number): ReturnType<typeof listConnectors>[number] =>
  listConnectors().find((c) => c.id === id)!

describe('a connector with an API key', () => {
  it('signs in with a pasted key as a bearer token, for a test and for chat', async () => {
    accepts = { header: 'authorization', value: 'Bearer made-up-key' }
    const id = add()
    setConnectorApiKey(id, { header: '', value: ' made-up-key ' })

    await expect(testConnector(id)).resolves.toMatchObject({
      ok: true,
      tools: [{ name: 'search_notes' }]
    })
    expect((await fetchTools(id)).map((tool) => tool.name)).toEqual(['search_notes'])
    expect(connectorApiKeyHeader(id)).toBe('Authorization')
    expect(opened).toEqual([])
  })

  it('sends the key as it is in the header the server names', async () => {
    accepts = { header: 'x-api-key', value: 'made-up-key' }
    const id = add()
    setConnectorApiKey(id, { header: 'X-API-Key', value: 'made-up-key' })
    await expect(testConnector(id)).resolves.toMatchObject({ ok: true })
  })

  it('says a refused key was refused, and opens no browser', async () => {
    accepts = { header: 'authorization', value: 'Bearer right' }
    const id = add()
    setConnectorApiKey(id, { header: 'Authorization', value: 'wrong' })
    await expect(testConnector(id)).resolves.toMatchObject({ ok: false })
    expect(row(id)).toMatchObject({
      status: 'error',
      status_detail: '401: the server refused the API key.'
    })
    expect(opened).toEqual([])
  })

  it('never carries the key to another address: not by redirect, not when the server changes', async () => {
    accepts = { header: 'x-api-key', value: 'made-up-key' }
    const id = add(`${address}/moved`)
    setConnectorApiKey(id, { header: 'X-API-Key', value: 'made-up-key' })
    await expect(testConnector(id)).resolves.toMatchObject({ ok: false })
    expect(elsewhere).toEqual([])

    updateConnector(id, { url: `${address}/elsewhere` })
    expect(connectorApiKeyHeader(id)).toBeNull()
  })

  it('refuses a key or header that would break the request', () => {
    const id = add()
    expect(() => setConnectorApiKey(id, { header: 'X Key', value: 'k' })).toThrow('header name')
    expect(() => setConnectorApiKey(id, { header: '', value: 'a\nb' })).toThrow('one line')
    expect(connectorApiKeyHeader(id)).toBeNull()
  })
})
