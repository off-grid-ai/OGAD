// A model's version for another engine: listed, downloaded, made active, then removed. Real model manager and
// registry over a temporary models folder; Hugging Face is the only boundary fake. LiteRT stands for both engines,
// because MLX exists only on a Mac.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const saved = { data: process.env.OFFGRID_DATA_DIR, engine: process.env.OFFGRID_ENGINE_FOLDER }
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-engine-version-'))
const engineDir = path.join(dataDir, 'engine-folder')
process.env.OFFGRID_DATA_DIR = dataDir
process.env.OFFGRID_ENGINE_FOLDER = engineDir

const manager = await import('../models-manager')
const { listEngineVersions } = await import('../models/engine-versions')
const { llm } = await import('../llm')
const { ogai, stopOgai } = await import('../ogai')
const { startModelServer, stopModelServer } = await import('../model-server')

const GGUF_REPO = 'unsloth/Qwen3.5-0.8B-GGUF'
const LITERT_REPO = 'litert-community/Qwen3.5-0.8B'
const FILE = 'Qwen3.5-0.8B_int8.litertlm'
const ID = `litert:${LITERT_REPO}/${FILE}`
/** Its name in the models folder. */
const LOCAL = `litert-community--Qwen3.5-0.8B--${FILE}`
/** Another model whose repo gave its file the same name. */
const OTHER_REPO = 'someone/Another-Model'
const OTHER_ID = `litert:${OTHER_REPO}/${FILE}`
const base = ['base_model:Qwen/Qwen3.5-0.8B', 'base_model:quantized:Qwen/Qwen3.5-0.8B']
const bytes = Buffer.alloc(2_000, 3)
const otherBytes = Buffer.alloc(2_000, 7)
const modelsDir = path.join(dataDir, 'models')

const repos: Record<string, object> = {
  [GGUF_REPO]: { id: GGUF_REPO, tags: ['gguf', ...base], siblings: [] },
  [LITERT_REPO]: {
    id: LITERT_REPO,
    downloads: 100,
    tags: ['litert-lm', 'litert', ...base],
    siblings: [{ rfilename: FILE, size: bytes.length }]
  },
  [OTHER_REPO]: {
    id: OTHER_REPO,
    tags: ['litert-lm', 'litert'],
    siblings: [{ rfilename: FILE, size: otherBytes.length }]
  }
}
const asked: string[] = []

const realFetch = globalThis.fetch.bind(globalThis)
const calls = path.join(dataDir, 'engine-calls.jsonl')
/** What reached the engine service, oldest first. */
const engineCalls = (): { url: string; key?: string; body: Record<string, unknown> }[] =>
  fs.existsSync(calls)
    ? fs
        .readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

/** The engine service as a real process: it answers chat, frees models, and refuses to when told. */
const refuseUnload = path.join(dataDir, 'refuse-unload')
function installEngineService(): void {
  const server = path.join(engineDir, 'server.cjs')
  fs.writeFileSync(
    server,
    `const fs = require('fs')
const models = []
let loaded = []
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
require('http').createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c)).on('end', () => {
    if (!req.url.endsWith('/health'))
      fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ url: req.url, key: req.headers.authorization, body: raw ? JSON.parse(raw) : {} }) + '\\n')
    if (req.url.endsWith('/unload') && fs.existsSync(${JSON.stringify(refuseUnload)})) { res.statusCode = 500; return res.end('{}') }
    res.setHeader('content-type', 'application/json')
    if (req.url.endsWith('/pull')) {
      const { model_name: name, recipe } = JSON.parse(raw)
      models.push({ id: name.replace('user.', ''), recipe, downloaded: true, labels: [] })
    }
    if (req.url.endsWith('/load')) {
      const { model_name, ...recipe_options } = JSON.parse(raw)
      const { recipe } = models.find(({ id }) => id === model_name)
      loaded = [{ model_name, recipe, recipe_options, backend_url: 'http://127.0.0.1:' + port }]
    }
    if (req.url.endsWith('/unload')) loaded = []
    if (req.url.endsWith('/health')) return res.end(JSON.stringify({ all_models_loaded: loaded }))
    if (req.url.endsWith('/system-info'))
      return res.end(JSON.stringify({ recipes: { litert: { backends: { cpu: { state: 'installed' } } } } }))
    if (/\\/models(\\?|$)/.test(req.url)) return res.end(JSON.stringify({ data: models }))
    if (!req.url.endsWith('/chat/completions')) return res.end('{}')
    const body = JSON.parse(raw)
    if (body.stream) {
      res.setHeader('content-type', 'text/event-stream')
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'Paris' } }] }) + '\\n\\n')
      return res.end('data: [DONE]\\n\\n')
    }
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Paris' }, finish_reason: 'stop' }] }))
  })
}).listen(port, '127.0.0.1')`
  )
  fs.writeFileSync(
    path.join(engineDir, 'lemond'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)} "$@"\n`,
    { mode: 0o755 }
  )
}

beforeEach(() => {
  const engine = path.join(engineDir, 'bin', 'litert-server')
  fs.mkdirSync(engine, { recursive: true })
  fs.writeFileSync(path.join(engineDir, 'engine.json'), JSON.stringify({ backend: 'cpu' }))
  fs.writeFileSync(
    path.join(engine, process.platform === 'win32' ? 'litert-server.exe' : 'litert-server'),
    ''
  )
  asked.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.hostname === '127.0.0.1') return realFetch(input, init)
      asked.push(url.href)
      const json = (body: unknown): Response => Response.json(body, { status: body ? 200 : 404 })
      if (url.pathname === '/api/models') return json([repos[LITERT_REPO]])
      if (url.pathname.startsWith('/api/models/'))
        return json(repos[url.pathname.slice('/api/models/'.length)] ?? null)
      if (url.pathname.endsWith('.json')) return new Response('', { status: 404 })
      const file = url.pathname.startsWith(`/${OTHER_REPO}/`) ? otherBytes : bytes
      return new Response(file, { headers: { 'content-length': String(file.length) } })
    })
  )
})

afterEach(async () => {
  await llm.unload().catch(() => {})
  await stopOgai()
  fs.rmSync(calls, { force: true })
  fs.rmSync(refuseUnload, { force: true })
  vi.unstubAllGlobals()
  fs.rmSync(modelsDir, { recursive: true, force: true })
  fs.rmSync(engineDir, { recursive: true, force: true })
})

afterAll(() => {
  if (saved.data === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = saved.data
  if (saved.engine === undefined) delete process.env.OFFGRID_ENGINE_FOLDER
  else process.env.OFFGRID_ENGINE_FOLDER = saved.engine
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe('a version for another engine', () => {
  it("is listed on the GGUF model's page when this computer has that engine", async () => {
    expect(await listEngineVersions(GGUF_REPO)).toMatchObject([
      { id: ID, format: 'litert', name: 'Qwen 3.5 0.8B', quant: 'INT8', sizeBytes: bytes.length }
    ])
  })

  it("is the file made for a graphics chip, when its publisher has one this computer's LiteRT runs", async () => {
    const plain = repos[LITERT_REPO]!
    const file = (runtime: string): string => `Qwen3.5-0.8B_int8_gpu_composite_${runtime}.litertlm`
    const names = [FILE, file('v0200'), file('v0990')]
    repos[LITERT_REPO] = {
      ...plain,
      siblings: names.map((rfilename) => ({ rfilename, size: bytes.length }))
    }
    try {
      const versions = await listEngineVersions(GGUF_REPO)
      expect(versions.map(({ id, recommended }) => ({ id, recommended }))).toEqual([
        { id: `litert:${LITERT_REPO}/${file('v0200')}`, recommended: true }
      ])
      // The plain file somebody already has still downloads and runs by its own id.
      expect(await manager.downloadModel(ID)).toEqual({ success: true })
      expect(await manager.listInstalled()).toContain(ID)
    } finally {
      repos[LITERT_REPO] = plain
    }
  })

  it('is not looked for when this computer has no such engine', async () => {
    fs.rmSync(engineDir, { recursive: true })
    const versions = await listEngineVersions(GGUF_REPO)
    expect(versions.filter(({ format }) => format === 'litert')).toEqual([])
  })

  it('downloads by its id, becomes the chat model on its own engine, and leaves nothing behind', async () => {
    expect(await manager.downloadModel(ID)).toEqual({ success: true })
    expect(await manager.listInstalled()).toContain(ID)
    // Every list names it as the model it is, never as its file.
    const { models } = (await manager.getCatalog()) as { models: { id: string; name: string }[] }
    expect(models.find(({ id }) => id === ID)?.name).toBe('Qwen 3.5 0.8B')
    expect((await manager.activateModel(ID)).success).toBe(true)
    expect(llm.engineModel()).toMatchObject({ format: 'litert', name: LOCAL })

    expect((await manager.deleteModel(ID)).success).toBe(true)
    expect(await manager.listInstalled()).not.toContain(ID)
    expect(fs.existsSync(path.join(modelsDir, LOCAL))).toBe(false)
    expect(llm.engineModel()).toBeNull()
  })

  it('never takes the file of another model that has the same file name', async () => {
    expect(await manager.downloadModel(ID)).toEqual({ success: true })
    expect(await manager.downloadModel(OTHER_ID)).toEqual({ success: true })
    expect(await manager.listInstalled()).toEqual(expect.arrayContaining([ID, OTHER_ID]))

    for (const [id, weights] of [
      [ID, bytes],
      [OTHER_ID, otherBytes]
    ] as const) {
      expect((await manager.activateModel(id)).success).toBe(true)
      expect(fs.readFileSync(llm.engineModel()!.path).equals(weights)).toBe(true)
    }
    expect((await manager.deleteModel(OTHER_ID)).success).toBe(true)
    expect(await manager.listInstalled()).toContain(ID)
  })
})

describe.skipIf(process.platform === 'win32')('the chosen model on its own engine', () => {
  const PORT = 17_913
  const ask = { messages: [{ role: 'user', content: 'Capital of France?' }] }
  const chat = (body: object, headers: Record<string, string> = {}): Promise<Response> =>
    realFetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ ...ask, ...body })
    })

  beforeEach(async () => {
    installEngineService()
    // The service read its list before the download, as it does when someone adds a model while chatting.
    await ogai()
    expect(await manager.downloadModel(ID)).toEqual({ success: true })
    expect((await manager.activateModel(ID)).success).toBe(true)
  })

  afterEach(() => {
    llm.setSettings({ gatewayMode: 'single' })
    stopModelServer()
  })

  it('starts, says it is ready, counts its memory, restarts and lets go, like any other', async () => {
    expect(llm.isReady()).toBe(false)
    expect(llm.runtime.footprintMB?.()).toBe(0)

    await llm.init()
    expect(llm.isReady()).toBe(true)
    expect(llm.runtime.footprintMB?.()).toBeGreaterThan(0)

    await llm.restart()
    expect(llm.isReady()).toBe(true)
    expect(engineCalls().filter(({ url }) => url.endsWith('/unload'))).toHaveLength(1)

    expect((await llm.unload()).stopped).toBe(true)
    expect(llm.isReady()).toBe(false)
    expect(llm.runtime.footprintMB?.()).toBe(0)
  })

  it('keeps its place in memory when the engine will not let go', async () => {
    await llm.init()
    fs.writeFileSync(refuseUnload, '')
    const [one, two] = await Promise.all([llm.unload(), llm.unload()])
    expect([one.stopped, two.stopped]).toEqual([false, false])
    expect(llm.runtime.footprintMB?.()).toBeGreaterThan(0)

    fs.rmSync(refuseUnload)
    expect((await llm.unload()).stopped).toBe(true)
  })

  it('says why when its engine cannot start', async () => {
    await stopOgai()
    fs.writeFileSync(path.join(engineDir, 'lemond'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    await expect(llm.restart()).rejects.toThrow('could not start')
    expect(llm.isReady()).toBe(false)
    expect(llm.lastError()).toContain('could not start')

    // Fixed: the next ask works at once.
    installEngineService()
    await llm.restart()
    expect(llm.isReady()).toBe(true)
    expect(llm.lastError()).toBeNull()
  })

  it('runs from where its files are, after the models folder moved away from them', async () => {
    const old = path.join(dataDir, 'left-behind')
    fs.mkdirSync(old, { recursive: true })
    fs.renameSync(path.join(modelsDir, LOCAL), path.join(old, LOCAL))
    const selected = vi
      .spyOn(llm, 'engineModel')
      .mockReturnValue({ format: 'litert', name: LOCAL, path: path.join(old, LOCAL) })
    await llm.init()
    expect(llm.isReady()).toBe(true)
    selected.mockRestore()
  })

  it.each(['single', 'team'] as const)('answers the API in %s mode', async (gatewayMode) => {
    llm.setSettings({ gatewayMode })
    await startModelServer(PORT)

    const plain = await chat({})
    expect(plain.status).toBe(200)
    expect(await plain.json()).toMatchObject({ choices: [{ message: { content: 'Paris' } }] })
    expect(await (await chat({ stream: true })).text()).toContain('Paris')

    const later = await chat({}, { 'x-async': 'true' })
    expect(later.status).toBe(202)

    await vi.waitFor(() =>
      expect(engineCalls().filter(({ url }) => url.endsWith('/chat/completions'))).toHaveLength(3)
    )
    for (const { key, body } of engineCalls().filter(({ url }) =>
      url.endsWith('/chat/completions')
    )) {
      // Its own name for the model, its key, and no thinking unless someone asked for it.
      expect(body.model).toBe(LOCAL)
      expect(key).toMatch(/^Bearer /)
      expect(body.chat_template_kwargs).toMatchObject({ enable_thinking: false })
    }
  })
})
