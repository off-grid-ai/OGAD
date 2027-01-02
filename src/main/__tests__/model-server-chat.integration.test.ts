/**
 * Real HTTP integration for the local OpenAI-compatible gateway chat seam.
 *
 * The native engine programs are the only fake: a loopback HTTP server speaks
 * llama-server's real SSE protocol behind OGAI-E. The production gateway must proxy
 * the first token before upstream completion, then preserve the rest of the stream.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import http from 'http'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { AddressInfo } from 'net'
import { appChatEngineThrough, type FakeLlamaEngine } from './harness/fake-llama-engine'
import { patientFetch } from 'ogai-e'

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-gateway-chat-'))
const MODEL_FILE = path.join(TMP_DIR, 'models', 'chat.gguf')
const hostFetch = globalThis.fetch.bind(globalThis)

vi.mock('electron', () => ({
  net: { isOnline: () => true },
  app: {
    getPath: () => TMP_DIR,
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getVersion: () => 'test'
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

let upstream: http.Server
let gatewayPort: number
let releaseUpstream: (() => void) | undefined
let upstreamRequest: Record<string, unknown> | undefined
let directChatReply: string | null = null
/** How long the model reads a prompt before its first word. */
let readsForMs = 0
let suiteModel = ''
let engine: FakeLlamaEngine
let startModelServer: typeof import('../model-server').startModelServer
let stopModelServer: typeof import('../model-server').stopModelServer
/** The folder of this computer's chat engine. */
const ENGINE = 'llama'
const THREADS_64 = '-t 64'
const previousDataDir = process.env.OFFGRID_DATA_DIR
const previousCatalogUrl = process.env.OFFGRID_MODEL_CATALOG_URL
const previousEngineEnv = {
  OFFGRID_BIN_DIR: process.env.OFFGRID_BIN_DIR,
  OFFGRID_LLAMA_PORT: process.env.OFFGRID_LLAMA_PORT
}

function fixtureBytes(fileName: string): Buffer {
  const bytes = Buffer.alloc(2048, 7)
  if (/\.gguf(?:\?|$)/i.test(fileName)) bytes.write('GGUF')
  return bytes
}

// The catalog this rig publishes: the bundled one, with each file's checksum set to the
// bytes the fixture download serves, so the real checksum gate passes for the right bytes.
const FIXTURE_CATALOG_URL = 'https://catalog.fixture.invalid/models.json'
let fixtureCatalog: string | undefined

async function publishFixtureCatalog(): Promise<void> {
  const remote = await import('../models/remote-catalog')
  const { desktopCatalog } = await import('../models-manager')
  // With the helper files the app adds to a model, so that those download from here as well. A voice's
  // folders are this computer's own: a published list names files alone.
  const filesOf = new Map(
    (await desktopCatalog())
      .filter(({ files }) => files.every((file) => !file.name.includes('/')))
      .map(({ id, files }) => [id, files])
  )
  const models = remote.baseCatalogModels().map((model) => ({
    ...model,
    files: (filesOf.get(model.id) ?? model.files).map((file) =>
      file.sha256
        ? {
            ...file,
            sha256: crypto.createHash('sha256').update(fixtureBytes(file.name)).digest('hex')
          }
        : file
    )
  }))
  fixtureCatalog = JSON.stringify({
    schemaVersion: 1,
    updatedAt: '2099-01-01',
    sections: { models }
  })
  process.env.OFFGRID_MODEL_CATALOG_URL = FIXTURE_CATALOG_URL
  await remote.initRemoteModelCatalog(TMP_DIR, () => {})
  // Later tests publish the same catalog again, which the check reports as unchanged.
  expect((await remote.checkForNewModels()).status).not.toBe('failed')
  expect(remote.remoteCatalogModels().length).toBe(models.length)
}

function fixtureDownload(url: string): Response {
  if (url === FIXTURE_CATALOG_URL && fixtureCatalog) {
    return new Response(fixtureCatalog, {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }
  const bytes = fixtureBytes(new URL(url).pathname)
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'content-length': String(bytes.length) }
  })
}

async function unusedPort(): Promise<number> {
  const probe = http.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

async function waitForGateway(): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1`)
      if (response.ok) return
    } catch {
      // The listen callback has not fired yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('gateway did not start')
}

beforeAll(async () => {
  process.env.OFFGRID_DATA_DIR = TMP_DIR
  upstream = http.createServer((req, res) => {
    if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/messages'].includes(req.url!)) {
      res.writeHead(404)
      res.end()
      return
    }

    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', async () => {
      upstreamRequest = JSON.parse(body) as Record<string, unknown>
      if (JSON.stringify(upstreamRequest.messages).includes('send me elsewhere')) {
        res.writeHead(302, {
          Location: 'https://attacker.invalid/redirected',
          'Set-Cookie': 'upstream-session=secret',
          'X-Upstream-Internal': 'private'
        })
        res.end()
        return
      }
      await new Promise((resolve) => setTimeout(resolve, readsForMs))
      if (directChatReply !== null) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            // Lemonade names a whole reply's model as it was asked for.
            model: upstreamRequest.model,
            choices: [{ message: { content: directChatReply } }],
            usage: { total_tokens: 3 }
          })
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // llama-server names the model in each frame by its file's path.
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'first' } }], model: MODEL_FILE })}\n\n`
      )
      await new Promise<void>((resolve) => {
        releaseUpstream = resolve
      })
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: ' second' } }], model: MODEL_FILE })}\n\n`
      )
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve, reject) => {
    upstream.once('error', reject)
    upstream.listen(0, '127.0.0.1', () => resolve())
  })
  // The app starts its own chat engine on the first chat; the suite's model above answers through it.
  ;({ engine, model: suiteModel } = await appChatEngineThrough(
    TMP_DIR,
    `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  ))
  ;({ startModelServer, stopModelServer } = await import('../model-server'))
  // The chat engine is up before the first test, as it is once the app has answered a chat.
  await (await import('../llm')).llm.init()

  gatewayPort = await unusedPort()
  startModelServer(gatewayPort)
  await waitForGateway()
})

afterAll(async () => {
  releaseUpstream?.()
  stopModelServer()
  ;(await import('../llm')).llm.stop()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
  fs.rmSync(TMP_DIR, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
  if (previousCatalogUrl === undefined) delete process.env.OFFGRID_MODEL_CATALOG_URL
  else process.env.OFFGRID_MODEL_CATALOG_URL = previousCatalogUrl
  for (const [name, value] of Object.entries(previousEngineEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('model gateway chat streaming', () => {
  it('reports and activates the Desktop remote Chat model through the management API', async () => {
    const remote = await import('../vision/remote-vision-server')
    const codec = await import('../../shared/remote-vision-server')
    const serverId = 'mobile-model-parity'
    const modelId = 'google/gemini-3.7-flash'
    const inventoryId = codec.remoteVisionModelId(serverId, modelId)

    try {
      remote.setRemoteVisionServerSettings({
        provider: 'custom',
        endpoint: 'https://openrouter.ai/api/v1',
        model: modelId,
        serverId,
        name: 'OpenRouter',
        // What the server's model list said: the gateway lists vision only from it.
        modelCatalog: [
          { id: modelId, name: modelId, kind: 'text', inputModalities: ['text', 'image'] }
        ]
      })

      const activeBefore = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models/active`)
      expect(activeBefore.status).toBe(200)
      expect(await activeBefore.json()).toMatchObject({ text: inventoryId })

      const inventory = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`)
      expect(inventory.status).toBe(200)
      const inventoryBody = (await inventory.json()) as {
        data: Array<Record<string, unknown>>
        models: Array<Record<string, unknown>>
      }
      expect(inventoryBody.data.find((entry) => entry.kind === 'chat')).toMatchObject({
        id: inventoryId,
        name: modelId,
        remote: true,
        capabilities: ['vision', 'tools']
      })
      expect(inventoryBody.models.find((entry) => entry.kind === 'chat')).toMatchObject({
        model: inventoryId
      })

      remote.deactivateRemoteVisionModel()
      const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: inventoryId, kind: 'text' })
      })

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ success: true })
      expect(remote.getRemoteVisionServerSettings().activeServerId).toBe(serverId)
    } finally {
      remote.removeRemoteVisionServer(serverId)
    }
  })

  it('keeps remote and local choices independent across all four modalities', async () => {
    const remote = await import('../vision/remote-vision-server')
    const activeModels = await import('../active-models')
    const manager = await import('../models-manager')
    const codec = await import('../../shared/remote-vision-server')
    const serverId = 'model-family-switch'
    const mediaModels = {
      text: 'remote-text',
      image: 'remote-image',
      voice: 'remote-voice',
      transcription: 'remote-transcription'
    }

    try {
      remote.setRemoteVisionServerSettings({
        provider: 'custom',
        endpoint: 'https://example.com/v1',
        model: mediaModels.text,
        mediaModels,
        serverId,
        name: 'Remote family'
      })
      await manager.setActiveModalChoice('image', 'local-image')
      await manager.setActiveModalChoice('speech', 'local-voice')
      await manager.setActiveModalChoice('transcription', 'local-transcription')
      expect(
        remote.getRemoteVisionServerSettings().servers.find((server) => server.id === serverId)
          ?.mediaModels
      ).toEqual(mediaModels)

      expect(
        await manager.activateModel(codec.remoteVisionModelId(serverId, mediaModels.text))
      ).toEqual({ success: true })
      expect(manager.getActiveModalities()).toEqual({
        computer_use: null,
        text: codec.remoteVisionModelId(serverId, mediaModels.text),
        image: 'local-image',
        speech: 'local-voice',
        transcription: 'local-transcription',
        video: null
      })

      await manager.activateModel(codec.remoteVisionModelId(serverId, mediaModels.voice))
      expect(manager.getActiveModalities()).toMatchObject({
        text: codec.remoteVisionModelId(serverId, mediaModels.text),
        image: 'local-image',
        speech: codec.remoteVisionModelId(serverId, mediaModels.voice),
        transcription: 'local-transcription'
      })

      await manager.activateModel(codec.remoteVisionModelId(serverId, mediaModels.image))
      await manager.activateModel(codec.remoteVisionModelId(serverId, mediaModels.transcription))
      await manager.setActiveModalChoice('speech', 'local-voice')
      expect(manager.getActiveModalities()).toMatchObject({
        text: codec.remoteVisionModelId(serverId, mediaModels.text),
        image: codec.remoteVisionModelId(serverId, mediaModels.image),
        speech: 'local-voice',
        transcription: codec.remoteVisionModelId(serverId, mediaModels.transcription)
      })
    } finally {
      activeModels.setActiveModal('image', null)
      activeModels.setActiveModal('speech', null)
      activeModels.setActiveModal('transcription', null)
      remote.removeRemoteVisionServer(serverId)
    }
  })

  it('routes a Mobile remote inventory id through its configured provider', async () => {
    const remote = await import('../vision/remote-vision-server')
    const codec = await import('../../shared/remote-vision-server')
    const serverId = 'mobile-gemini-route'
    const modelId = 'google/gemini-3.7-flash'
    let providerBody: Record<string, unknown> | undefined
    let providerAuthorization: string | undefined
    const provider = http.createServer((request, response) => {
      let raw = ''
      request.setEncoding('utf8')
      request.on('data', (chunk) => {
        raw += chunk
      })
      request.on('end', () => {
        providerBody = JSON.parse(raw) as Record<string, unknown>
        providerAuthorization = request.headers.authorization
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ choices: [{ message: { content: 'Real Gemini answer' } }] }))
      })
    })
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve))
    const providerPort = (provider.address() as AddressInfo).port
    const localRequestBefore = upstreamRequest

    try {
      remote.setRemoteVisionServerSettings({
        provider: 'custom',
        endpoint: `http://127.0.0.1:${providerPort}/v1`,
        model: modelId,
        serverId,
        name: 'Gemini provider',
        apiKey: 'provider-secret'
      })
      const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: codec.remoteVisionModelId(serverId, modelId),
          stream: false,
          messages: [{ role: 'user', content: 'Do not echo me' }]
        })
      })

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        choices: [{ message: { content: 'Real Gemini answer' } }]
      })
      expect(providerBody).toMatchObject({
        model: modelId,
        stream: false,
        messages: [{ role: 'user', content: 'Do not echo me' }]
      })
      expect(providerAuthorization).toBe('Bearer provider-secret')
      expect(upstreamRequest).toBe(localRequestBefore)
    } finally {
      remote.removeRemoteVisionServer(serverId)
      await new Promise<void>((resolve) => provider.close(() => resolve()))
    }
  })

  it('never switches off reasoning an OpenRouter model requires, as Chat does', async () => {
    // Gemini 3.7 Flash on OpenRouter refuses "reasoning off" with HTTP 400 ("Reasoning is mandatory
    // for this endpoint and cannot be disabled"). The browser's Agent asks with thinking off.
    const remote = await import('../vision/remote-vision-server')
    const codec = await import('../../shared/remote-vision-server')
    const bodies: Record<string, unknown>[] = []
    const provider = http.createServer((request, response) => {
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            data: [
              { id: 'google/gemini-3.7-flash', reasoning: { mandatory: true } },
              { id: 'openai/gpt-5.6', reasoning: { mandatory: false } }
            ]
          })
        )
        return
      }
      let raw = ''
      request.setEncoding('utf8')
      request.on('data', (chunk) => {
        raw += chunk
      })
      request.on('end', () => {
        bodies.push(JSON.parse(raw) as Record<string, unknown>)
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
      })
    })
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve))
    const port = (provider.address() as AddressInfo).port
    const ask = async (serverId: string, model: string): Promise<Record<string, unknown>> => {
      remote.setRemoteVisionServerSettings({
        provider: 'openrouter',
        endpoint: `http://127.0.0.1:${port}/v1`,
        model,
        serverId,
        name: 'Synthetic OpenRouter',
        apiKey: 'synthetic-key'
      })
      const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: codec.remoteVisionModelId(serverId, model),
          stream: false,
          chat_template_kwargs: { enable_thinking: false },
          messages: [{ role: 'user', content: 'Reply with three words' }]
        })
      })
      expect(response.status).toBe(200)
      return bodies.at(-1)!
    }

    try {
      const mandatory = await ask('or-mandatory', 'google/gemini-3.7-flash')
      expect(mandatory).not.toHaveProperty('reasoning')
      expect(mandatory).not.toHaveProperty('chat_template_kwargs')
      const optional = await ask('or-optional', 'openai/gpt-5.6')
      expect(optional).toMatchObject({ reasoning: { effort: 'none' } })
    } finally {
      remote.removeRemoteVisionServer('or-mandatory')
      remote.removeRemoteVisionServer('or-optional')
      await new Promise<void>((resolve) => provider.close(() => resolve()))
    }
  })

  it('rejects malformed input with a stable JSON envelope and remains healthy', async () => {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"messages":['
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toEqual({
      error: { message: 'Invalid JSON body.', type: 'invalid_request_error' }
    })

    const health = await fetch(`http://127.0.0.1:${gatewayPort}/v1`)
    expect(health.status).toBe(200)
    expect(health.headers.get('content-type')).toContain('application/json')
  })

  it('forwards the real request and streams tokens before llama-server completes', async () => {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'active',
        stream: true,
        messages: [{ role: 'user', content: 'Reply in two chunks' }]
      })
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('x-request-id')).toBeTruthy()

    const reader = response.body!.getReader()
    // The early stream may first say the model is loading; the first token still comes before the end.
    let first = ''
    while (!first.includes('"content"'))
      first += new TextDecoder().decode((await reader.read()).value)
    expect(first).toContain('"content":"first"')
    expect(first).not.toContain('[DONE]')
    expect(upstreamRequest).toMatchObject({
      stream: true,
      messages: [{ role: 'user', content: 'Reply in two chunks' }]
    })

    releaseUpstream?.()
    let rest = first
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      rest += new TextDecoder().decode(chunk.value)
    }
    expect(rest).toContain('"content":" second"')
    expect(rest).toContain('data: [DONE]')
    // Every frame names the model by the id /v1/models lists: no engine's name for it, and no path on this computer.
    // (The app's own "loading" frame, before the reply, shows the model's display name.)
    const names = [...rest.matchAll(/^data: (\{.*"choices":.*\})$/gm)].map(
      ([, frame]) => (JSON.parse(frame!) as { model?: string }).model
    )
    expect(names.filter(Boolean).length).toBeGreaterThanOrEqual(2)
    expect(new Set(names.filter(Boolean))).toEqual(new Set([suiteModel]))
    expect(rest).not.toContain(TMP_DIR)
  })

  it('names the model of a whole reply by the id the API lists, whichever name asked for it', async () => {
    directChatReply = 'whole'
    try {
      for (const model of ['active', suiteModel, 'gpt-4o', undefined]) {
        const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }] })
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          model: suiteModel,
          choices: [{ message: { content: 'whole' } }]
        })
      }
      const listed = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`)
      const { data } = (await listed.json()) as { data: { id: string }[] }
      expect(data.map(({ id }) => id)).toContain(suiteModel)
    } finally {
      directChatReply = null
    }
  })

  it('waits for a prompt that takes longer to read than fetch itself would wait', async () => {
    // Node's fetch gives up on a silent server after five minutes. Here it gives up after one second.
    await fetch(`http://127.0.0.1:${gatewayPort}/health`)
    const inUse = Symbol.for('undici.globalDispatcher.1')
    type Dispatcher = { dispatch: (request: object, handler: unknown) => boolean }
    const node = globalThis as unknown as Record<symbol, Dispatcher>
    const usual = node[inUse]!
    node[inUse] = {
      dispatch: (request, handler) =>
        usual.dispatch({ ...request, headersTimeout: 1_000, bodyTimeout: 1_000 }, handler)
    }
    directChatReply = 'read it all'
    readsForMs = 4_000
    try {
      const ask = (path: string, body: object): Promise<Response> =>
        patientFetch(`http://127.0.0.1:${gatewayPort}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: suiteModel, ...body })
        })
      const messages = [{ role: 'user', content: 'A very long prompt' }]
      for (const path of ['/v1/chat/completions', '/v1/messages']) {
        const reply = await ask(path, { messages })
        expect(reply.status).toBe(200)
        expect(await reply.json()).toMatchObject({
          choices: [{ message: { content: 'read it all' } }]
        })
      }
    } finally {
      node[inUse] = usual
      directChatReply = null
      readsForMs = 0
    }
  }, 30_000)

  it("passes on the chat engine's own routes, and none of OGAI-E's", async () => {
    directChatReply = 'whole'
    const ask = (path: string, body?: unknown): Promise<Response> =>
      fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        headers: { 'Content-Type': 'application/json' }
      })
    try {
      const messages = [{ role: 'user', content: 'Hello' }]
      const answered = await ask('/v1/messages', { model: suiteModel, messages })
      expect(answered.status).toBe(200)
      expect(await answered.json()).toMatchObject({ choices: [{ message: { content: 'whole' } }] })
      expect(upstreamRequest).toEqual({ messages })
      expect((await ask('/props')).status).toBe(200)
      // llama-server's short names reach the same answers.
      const short = await ask('/chat/completions', { model: suiteModel, messages })
      expect(await short.json()).toMatchObject({
        model: suiteModel,
        choices: [{ message: { content: 'whole' } }]
      })
      // Each list says the second it was made in, and the second may turn between the two.
      const models = async (path: string): Promise<unknown> => {
        const list = (await (await ask(path)).json()) as { data: Record<string, unknown>[] }
        return { ...list, data: list.data.map((model) => ({ ...model, created: undefined })) }
      }
      expect(await models('/models')).toEqual(await models('/v1/models'))
      expect((await ask('/v1/health')).status).toBe(200)
      // Loading, freeing and watching models is this app's work: no other program reaches OGAI-E's own routes here.
      for (const path of ['/v1/events', '/v1/queue', '/v1/nothing'])
        expect((await ask(path)).status).toBe(404)
      expect((await ask('/v1/models/unload', { model: suiteModel })).status).toBe(404)
    } finally {
      directChatReply = null
    }
  })

  it('lets the next request run when a waiting client disconnects (4.1.1 wedge)', async () => {
    const chat = (content: string, stream: boolean, signal?: AbortSignal): Promise<Response> =>
      fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'active', stream, messages: [{ role: 'user', content }] }),
        signal
      })
    const askedFor = (content: string): boolean =>
      JSON.stringify(upstreamRequest?.messages ?? '').includes(content)
    const until = async (done: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5_000
      while (!done()) {
        if (Date.now() > deadline) throw new Error('timed out')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    const drain = async (response: Response): Promise<string> => {
      const reader = response.body!.getReader()
      let text = ''
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) return text
        text += new TextDecoder().decode(chunk.value)
      }
    }

    const running = await chat('running one', true)
    await until(() => askedFor('running one'))
    // The first waiter leaves before its turn: one non-streaming, as the field client sent.
    const leaving = new AbortController()
    const left = chat('waiting one that leaves', false, leaving.signal).catch(() => null)
    const next = chat('waiting one that stays', true)
    await new Promise((resolve) => setTimeout(resolve, 100))
    leaving.abort()
    await left

    releaseUpstream?.()
    expect(await drain(running)).toContain('data: [DONE]')
    await until(() => askedFor('waiting one that stays'))
    expect(askedFor('waiting one that leaves')).toBe(false)
    releaseUpstream?.()
    expect(await drain(await next)).toContain('"content":" second"')
  })

  it('does not forward redirects or arbitrary headers from the model process', async () => {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'active',
        messages: [{ role: 'user', content: 'send me elsewhere' }]
      })
    })

    expect(response.status).toBe(502)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('x-upstream-internal')).toBeNull()
  })

  it('downloads only the manually chosen model, activates it, and answers (#11)', async () => {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return url.startsWith('http://127.0.0.1:')
        ? hostFetch(input, init)
        : Promise.resolve(fixtureDownload(url))
    })
    await publishFixtureCatalog()
    directChatReply = 'manual model ready'

    const [{ llm }, setup, manager] = await Promise.all([
      import('../llm'),
      import('../setup'),
      import('../models-manager')
    ])
    try {
      const chosen = await setup.getRecommendation('conservative')
      expect(chosen).not.toBeNull()

      expect(await manager.downloadModel(chosen!.id)).toEqual({ success: true })
      // Beside the suite's own chat model, only the chosen one was downloaded.
      expect((await manager.listInstalled()).filter((id) => id !== suiteModel)).toEqual([
        chosen!.id
      ])
      expect(await manager.activateModel(chosen!.id)).toEqual({ success: true })
      await llm.restart()

      expect(await llm.chat('Confirm this manually selected model is usable')).toBe(
        'manual model ready'
      )
      expect(manager.getActiveModel()).toBe(chosen!.id)
    } finally {
      llm.stop()
      llm.reloadModel()
      directChatReply = null
      vi.unstubAllGlobals()
      fs.rmSync(path.join(TMP_DIR, 'models'), { recursive: true, force: true })
    }
  })

  it('configures the recommended local baseline and activates every chosen model (#10)', async () => {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return url.startsWith('http://127.0.0.1:')
        ? hostFetch(input, init)
        : Promise.resolve(fixtureDownload(url))
    })
    await publishFixtureCatalog()

    const [{ llm }, setup, manager] = await Promise.all([
      import('../llm'),
      import('../setup'),
      import('../models-manager')
    ])
    try {
      // Conservative still installs the complete lightweight local baseline while
      // avoiding the heavyweight image-runtime download in this deterministic rig.
      // No model is downloaded yet, so the mode is saved for the first launch without a relaunch.
      await expect(llm.setSettings({ performanceMode: 'conservative' })).resolves.toBeUndefined()
      const plan = await setup.getSetupPlan()
      expect(plan.mode).toBe('conservative')
      // The plan offers the baseline first; anything after it is opt-in.
      const baseline = plan.items.slice(0, 3)
      expect(baseline.map((item) => item.kind)).toEqual(['chat', 'transcription', 'voice'])
      const optIn = plan.items.slice(3)

      const progress: import('../setup').SetupProgress[] = []
      const result = await setup.autoConfigure((event) => progress.push(event))

      expect(result).toMatchObject({ success: true, modelId: plan.items[0]?.id })
      expect(progress.at(-1)).toMatchObject({ phase: 'done', modelId: plan.items[0]?.id })
      const installed = await manager.listInstalled()
      expect(installed).toEqual(expect.arrayContaining(baseline.map((item) => item.id)))
      // With nothing chosen, Configure for me installs only the baseline.
      for (const item of optIn) expect(installed).not.toContain(item.id)
      expect(manager.getActiveModel()).toBe(plan.items[0]?.id)
      expect(manager.getActiveModalities()).toMatchObject({
        text: plan.items[0]?.id,
        transcription: plan.items.find((item) => item.kind === 'transcription')?.id,
        speech: plan.items.find((item) => item.kind === 'voice')?.id
      })
    } finally {
      llm.stop()
      vi.unstubAllGlobals()
    }
  })

  it('brings the working engine back when a launch setting fails, unset values included (item 4)', async () => {
    // The engine refuses 64 threads, as llama-server does when the value cannot be honoured.
    engine.failLoad(ENGINE, 'error: thread count 64 is not supported on this machine', THREADS_64)
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return url.startsWith('http://127.0.0.1:')
        ? hostFetch(input, init)
        : Promise.resolve(fixtureDownload(url))
    })
    await publishFixtureCatalog()

    const [{ llm }, setup] = await Promise.all([import('../llm'), import('../setup')])
    try {
      // The lightweight baseline, as in the setup journey above, keeps this rig deterministic.
      await llm.setSettings({ performanceMode: 'conservative' }).catch(() => {})
      const configured = await setup.autoConfigure(() => {})
      expect(configured).toMatchObject({ success: true })
      await llm.init()
      expect(llm.isReady()).toBe(true)
      expect(llm.getSettings().threads).toBeUndefined()

      await expect(llm.setSettings({ threads: 64 })).rejects.toThrow()

      // The engine runs again with the setting it had, unset rather than the 64 that failed,
      // and the failed value is not what was saved.
      await vi.waitFor(() => expect(llm.isReady()).toBe(true), { timeout: 10_000 })
      expect(llm.getSettings().threads).toBeUndefined()
      const saved = JSON.parse(
        fs.readFileSync(path.join(TMP_DIR, 'models', 'llm-settings.json'), 'utf8')
      ) as { threads?: number }
      expect(saved.threads).toBeUndefined()
    } finally {
      llm.stop()
      vi.unstubAllGlobals()
      engine.mend(ENGINE)
    }
  })

  it('carries native engine stderr into the actionable System Health result (#14)', async () => {
    engine.failLoad(ENGINE, "unknown model architecture: 'gemma4'")

    const [{ llm }, setup] = await Promise.all([import('../llm'), import('../setup')])
    try {
      await expect(llm.restart()).rejects.toThrow(/too new for this version/i)
      // The crash handler has a delayed retry. Pausing is the real lifecycle intent
      // that prevents that recovery timer from leaking work beyond this journey.
      llm.pause()

      const health = await setup.getSystemHealth()
      const chat = health.components.find((component) => component.id === 'chat')
      expect(chat).toMatchObject({ status: 'down' })
      expect(chat?.detail).toMatch(/too new for this version/i)
      expect(chat?.detail).toContain('Update Off Grid AI, or pick another model')
      expect(chat?.detail).not.toBe('Model installed but server is not running')
    } finally {
      llm.pause()
      engine.mend(ENGINE)
    }
  })
})
