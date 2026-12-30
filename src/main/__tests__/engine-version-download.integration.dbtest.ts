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
const { EXTRA_ENGINES } = await import('../model-server/lemonade-process')
const { llm } = await import('../llm')

const GGUF_REPO = 'unsloth/Qwen3.5-0.8B-GGUF'
const LITERT_REPO = 'litert-community/Qwen3.5-0.8B'
const FILE = 'Qwen3.5-0.8B_int8.litertlm'
const ID = `litert:${LITERT_REPO}/${FILE}`
const base = ['base_model:Qwen/Qwen3.5-0.8B', 'base_model:quantized:Qwen/Qwen3.5-0.8B']
const bytes = Buffer.alloc(2_000, 3)
const modelsDir = path.join(dataDir, 'models')

const repos: Record<string, object> = {
  [GGUF_REPO]: { id: GGUF_REPO, tags: ['gguf', ...base], siblings: [] },
  [LITERT_REPO]: {
    id: LITERT_REPO,
    downloads: 100,
    tags: ['litert-lm', 'litert', ...base],
    siblings: [{ rfilename: FILE, size: bytes.length }]
  }
}
const asked: string[] = []

beforeEach(() => {
  const engine = path.join(engineDir, 'bin', EXTRA_ENGINES.litert)
  fs.mkdirSync(engine, { recursive: true })
  fs.writeFileSync(path.join(engineDir, 'engine.json'), JSON.stringify({ backend: 'cpu' }))
  fs.writeFileSync(
    path.join(engine, process.platform === 'win32' ? 'litert-server.exe' : 'litert-server'),
    ''
  )
  asked.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input)
      asked.push(url.href)
      const json = (body: unknown): Response => Response.json(body, { status: body ? 200 : 404 })
      if (url.pathname === '/api/models') return json([repos[LITERT_REPO]])
      if (url.pathname.startsWith('/api/models/'))
        return json(repos[url.pathname.slice('/api/models/'.length)] ?? null)
      if (url.pathname.endsWith('.json')) return new Response('', { status: 404 })
      return new Response(bytes, { headers: { 'content-length': String(bytes.length) } })
    })
  )
})

afterEach(() => {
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
    expect(llm.engineModel()).toMatchObject({ format: 'litert', name: FILE })

    expect((await manager.deleteModel(ID)).success).toBe(true)
    expect(await manager.listInstalled()).not.toContain(ID)
    expect(fs.existsSync(path.join(modelsDir, FILE))).toBe(false)
    expect(llm.engineModel()).toBeNull()
  })
})
