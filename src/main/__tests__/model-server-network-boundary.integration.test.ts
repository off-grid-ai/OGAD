import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startModelServer, stopModelServer } from '../model-server'

// Its own profile, so the gateway reads its own (empty) key store, not one another test left behind.
const previousDataDir = process.env.OFFGRID_DATA_DIR

let gatewayPort = 0

function nonLoopbackIpv4Address(): string | undefined {
  return Object.values(os.networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find((address) => address.family === 'IPv4' && !address.internal)?.address
}

async function freeLoopbackPort(): Promise<number> {
  const probe = net.createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolve)
  })
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => (error ? reject(error) : resolve()))
  })
  return port
}

async function waitForLoopbackGateway(): Promise<Response> {
  const deadline = Date.now() + 2_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      return await fetch(`http://127.0.0.1:${String(gatewayPort)}/v1`)
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  throw lastError
}

function acceptsTcpConnection(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: gatewayPort })
    const finish = (accepted: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(accepted)
    }
    socket.setTimeout(1_000)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

beforeAll(async () => {
  process.env.OFFGRID_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-gateway-boundary-'))
  gatewayPort = await freeLoopbackPort()
  startModelServer(gatewayPort)
})

afterAll(() => {
  stopModelServer()
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
})

describe('model gateway network boundary', () => {
  it.each(['/v1/models/pull', '/mcp'])(
    'refuses website requests and preflight before handling %s',
    async (route) => {
      await waitForLoopbackGateway()
      for (const method of ['POST', 'OPTIONS']) {
        const response = await fetch(`http://127.0.0.1:${gatewayPort}${route}`, {
          method,
          headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
          body: method === 'POST' ? '{invalid json' : undefined
        })
        expect(response.status).toBe(403)
        expect(response.headers.get('access-control-allow-origin')).toBeNull()
        expect(response.headers.get('access-control-allow-private-network')).toBeNull()
        expect(await response.json()).toMatchObject({ error: { type: 'forbidden' } })
      }
    }
  )

  it.each([
    undefined,
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    'moz-extension://test-browser',
    'file://'
  ])('serves native and permitted browser clients with origin %s', async (origin) => {
    await waitForLoopbackGateway()
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1`, {
      headers: origin ? { origin } : {}
    })
    expect(response.status).toBe(200)
    // Only a trusted origin is echoed; any other browser origin gets the wildcard.
    expect(response.headers.get('access-control-allow-origin')).toBe(
      origin === undefined ? null : origin === 'file://' ? origin : '*'
    )
    expect(response.headers.get('access-control-allow-private-network')).toBe(
      origin ? 'true' : null
    )
  })

  it.each([
    'null',
    'https://evil.example',
    'app://obsidian.md',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    'moz-extension://test-browser'
  ])(
    'keeps the inference routes open to origin %s, as 0.0.54 did, but never the protected ones',
    async (origin) => {
      await waitForLoopbackGateway()
      for (const route of ['/health', '/v1', '/v1/models', '/v1/models/catalog']) {
        const response = await fetch(`http://127.0.0.1:${gatewayPort}${route}`, {
          headers: { origin }
        })
        expect(response.status).toBe(200)
        expect(response.headers.get('access-control-allow-origin')).toBe('*')
        expect(response.headers.get('access-control-allow-credentials')).toBeNull()
      }
      for (const [method, route] of [
        ['POST', '/v1/models/pull'],
        ['POST', '/v1/models/activate'],
        ['POST', '/v1/settings'],
        ['POST', '/mcp'],
        ['DELETE', '/v1/models/anything']
      ] as const) {
        const response = await fetch(`http://127.0.0.1:${gatewayPort}${route}`, {
          method,
          headers: { origin, 'content-type': 'application/json' },
          body: method === 'POST' ? '{}' : undefined
        })
        expect(response.status).toBe(403)
        expect(response.headers.get('access-control-allow-origin')).toBeNull()
      }
      // A preflight is judged by the method it asks for.
      const preflight = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'POST' }
      })
      expect(preflight.status).toBe(403)
    }
  )

  it('allows the local gateway documentation page preflight', async () => {
    await waitForLoopbackGateway()
    for (const origin of [`http://127.0.0.1:${gatewayPort}`]) {
      const response = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
        method: 'OPTIONS',
        headers: { origin }
      })
      expect(response.status).toBe(204)
      expect(response.headers.get('access-control-allow-origin')).toBe(origin)
    }
  })

  it('serves the production gateway over IPv4 loopback', async () => {
    const response = await waitForLoopbackGateway()

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      message: 'Off Grid AI local gateway. OpenAI-compatible API.'
    })
  })

  // The phone finds this Mac by scanning the subnet for :7878, so a loopback-only
  // listener is invisible to it however healthy the gateway is. Binding every
  // interface is the feature, and this asserts it stays that way.
  const lanAddress = nonLoopbackIpv4Address()
  it.skipIf(!lanAddress)('listens on the LAN so a paired phone can reach it', async () => {
    expect(await acceptsTcpConnection(lanAddress!)).toBe(true)
  })

  // Reachable does not mean writable: the gateway does not authenticate, so the routes
  // that change this machine's state check the peer address rather than trusting the bind.
  it.skipIf(!lanAddress)('still refuses settings mutations from off-machine', async () => {
    const response = await fetch(`http://${lanAddress!}:${String(gatewayPort)}/v1/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    })

    expect(response.status).toBe(403)
  })

  it('answers speech-to-text with no model as a 409 that names the Whisper to download', async () => {
    await waitForLoopbackGateway()
    const form = new FormData()
    form.append('file', new Blob([Buffer.alloc(3_200)], { type: 'audio/wav' }), 'clip.wav')
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/audio/transcriptions`, {
      method: 'POST',
      body: form
    })
    const body = (await response.json()) as {
      error: { type: string; message: string; suggested_model?: string }
    }
    expect(response.status).toBe(409)
    expect(body.error.type).toBe('model_not_installed')
    expect(body.error.suggested_model).toMatch(/whisper/i)
    expect(body.error.message).toContain('No transcription model is installed')
  })
})
