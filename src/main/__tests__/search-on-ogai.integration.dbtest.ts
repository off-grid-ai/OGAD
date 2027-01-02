/**
 * Search runs on OGAI-E: vectors, re-ranking and the web page ranker. The app's code, the SDK and OGAI-E's server are
 * real; the search engine program, Hugging Face and Electron are not.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { installFakeLlamaEngine } from './harness/fake-llama-engine'
import {
  installFakeSearchEngine,
  writeSearchModel,
  type FakeSearchEngine
} from './harness/fake-search-engine'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-search-ogai-'))
const MODELS = path.join(PROFILE, 'models')
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let engine: FakeSearchEngine
let search: typeof import('../embeddings').embeddings
let door: typeof import('../ogai')
/** What Hugging Face has, by path; anything else is a 404. A promise is a file still on its way. */
const hub = new Map<string, string | Promise<string>>()

beforeAll(async () => {
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
  vi.stubEnv('OFFGRID_RESOURCE_DIR', undefined)
  vi.stubEnv('OFFGRID_EMBEDDINGS_OFFLINE', undefined)
  installFakeLlamaEngine(path.join(PROFILE, 'bin'))
  engine = installFakeSearchEngine(path.join(PROFILE, 'bin'))
  const { configureRuntime } = await import('../runtime-env')
  configureRuntime({ dataDir: PROFILE, modelsDir: MODELS })
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname !== 'huggingface.co') return real(input, init)
    const file = await hub.get(url.pathname)
    return file === undefined ? new Response('no', { status: 404 }) : new Response(file)
  })
  search = (await import('../embeddings')).embeddings
  door = await import('../ogai')
})

afterAll(async () => {
  await search.shutdown()
  await door.stopOgai()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

it('re-ranks passages from 0 to 1, in the order they were given', async () => {
  const { DOCUMENT_RERANKER } = await import('../embedding-models')
  writeSearchModel(MODELS, DOCUMENT_RERANKER, 'model_quantized.onnx')
  const scores = await search.rerank('blue whale song', [
    'tax return',
    'the blue whale has a song',
    'blue paint'
  ])
  expect(scores).toHaveLength(3)
  expect(Math.max(...scores)).toBe(scores[1])
  expect(scores[2]).toBeCloseTo(0.5, 5)
  expect(Math.min(...scores)).toBeGreaterThan(0)
  expect(Math.max(...scores)).toBeLessThan(1)
})

it('fetches a model it does not have, weights in parts included, then uses the copy on disk', async () => {
  const id = 'someone/their-model'
  const at = (name: string): string => `/${id}/resolve/main/${name}`
  hub.set(
    at('config.json'),
    JSON.stringify({ 'transformers.js_config': { use_external_data_format: true } })
  )
  for (const name of ['tokenizer.json', 'tokenizer_config.json', 'onnx/model.onnx'])
    hub.set(at(name), 'file')

  // One part is missing on the Hub: nothing half-downloaded may pass for a model.
  await expect(search.embed(['hello'], { model: id })).rejects.toThrow('404')
  expect(fs.existsSync(path.join(MODELS, '.cache', id, 'onnx', 'model.onnx'))).toBe(false)

  hub.set(at('onnx/model.onnx_data'), 'weights')
  expect(await search.embed(['hello'], { model: id })).toHaveLength(1)
  expect(fs.readdirSync(path.join(MODELS, '.cache', id, 'onnx')).sort()).toEqual([
    'model.onnx',
    'model.onnx_data'
  ])
  hub.clear()
  expect(await search.embed(['hello again'], { model: id })).toHaveLength(1)
})

it('answers with a model it has while another is still being downloaded', async () => {
  const { DEFAULT_EMBEDDER, DOCUMENT_EMBEDDER } = await import('../embedding-models')
  writeSearchModel(MODELS, DEFAULT_EMBEDDER.model)
  let arrive = (_: string): void => {}
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json'])
    hub.set(`/${DOCUMENT_EMBEDDER}/resolve/main/${name}`, '{}')
  hub.set(
    `/${DOCUMENT_EMBEDDER}/resolve/main/onnx/model.onnx`,
    new Promise((resolve) => (arrive = resolve))
  )
  const indexing = search.embedDocumentTexts(['a page of a document'])
  const alsoIndexing = search.embedDocumentTexts(['its next page'])

  const started = Date.now()
  expect(await search.embed(['which tool is this for'], { interactive: true })).toHaveLength(1)
  expect(Date.now() - started).toBeLessThan(2_000)

  arrive('weights')
  expect(await indexing).toHaveLength(1)
  expect(await alsoIndexing).toHaveLength(1)
  hub.clear()
})

it('scores web page lines with the raw score, best first for the question', async () => {
  const ranker = await import('../browser/web-ranker')
  expect(ranker.webRankerInstalled()).toBe(false)
  const file = writeSearchModel(PROFILE, 'x')
  fs.renameSync(path.dirname(path.dirname(file)), path.join(PROFILE, ranker.WEB_RANKER_ID))
  expect(ranker.webRankerInstalled()).toBe(true)
  expect(
    await ranker.scoreWebLines('cheap flight', ['link "Help"', 'button "Cheap flight"'])
  ).toEqual([-4, 4])
  expect(await ranker.scoreWebLines('cheap flight', [])).toEqual([])
})

it('frees its models when it restarts, and the next search loads them again', async () => {
  const { DEFAULT_EMBEDDER } = await import('../embedding-models')
  const file = writeSearchModel(MODELS, DEFAULT_EMBEDDER.model)
  const ai = await door.ogai()
  const inMemory = async (): Promise<string[]> => (await ai.loaded()).map(({ model }) => model)
  await search.generateEmbedding('one')
  expect(await inMemory()).toContainEqual(expect.stringContaining('all-MiniLM-L6-v2'))
  await search.restart()
  expect(await inMemory()).not.toContainEqual(expect.stringContaining('all-MiniLM-L6-v2'))
  expect(await search.generateEmbedding('two')).toHaveLength(384)
  // Long text is cut as it always was, or indexes made before this would stop matching.
  expect(engine.requests().at(-1)).toMatchObject({ model: file, keep_end_token: false })
})
