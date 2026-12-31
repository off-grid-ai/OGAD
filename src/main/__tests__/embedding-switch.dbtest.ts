// Switching the embedding model, as the current design works it (26e8e9dc2): the choice is saved
// once the work already queued has finished, and the same running service then embeds with the new
// model on request - no restart. Embeddings that carry no corpus of their own (/v1/embeddings, MCP,
// tool routing) keep the default embedder whatever is chosen.
//
// Fakes: Electron (app paths, keychain) and the search engine program. The choice file, the settings database, the
// queue, the service, the SDK and OGAI-E's server run for real on a synthetic profile.
import { afterAll, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const profile = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => profile.dir, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

profile.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-embedding-switch-'))
fs.mkdirSync(path.join(profile.dir, 'models'))

import { installFakeLlamaEngine } from './harness/fake-llama-engine'
import { installFakeSearchEngine, writeSearchModel } from './harness/fake-search-engine'
import { ogai, stopOgai } from '../ogai'
import { configureRuntime } from '../runtime-env'
import { getDB } from '../database'
import { embeddings } from '../embeddings'
import { DEFAULT_EMBEDDING_MODEL, getEmbeddingModelId } from '../embedding-model-choice'
import { DEFAULT_EMBEDDER } from '../embedding-models'

configureRuntime({ dataDir: profile.dir, modelsDir: path.join(profile.dir, 'models') })

const NEXT_MODEL = 'Xenova/all-MiniLM-L12-v2'

installFakeLlamaEngine(path.join(profile.dir, 'bin'))
const engine = installFakeSearchEngine(path.join(profile.dir, 'bin'))
const [DEFAULT_FILE, NEXT_FILE] = [DEFAULT_EMBEDDER.model, NEXT_MODEL].map((id) =>
  writeSearchModel(path.join(profile.dir, 'models'), id)
)

afterAll(async () => {
  engine.release()
  await embeddings.shutdown()
  await stopOgai()
  getDB().close()
  fs.rmSync(profile.dir, { recursive: true, force: true })
})

it('saves a switch after the work already queued, then embeds with the new model without a restart', async () => {
  engine.hold()
  const first = embeddings.generateEmbedding('first')
  await vi.waitFor(() => expect(engine.requests()).toHaveLength(1), { timeout: 5000 })
  const switched = embeddings.switchModel(NEXT_MODEL)

  // The embedding in flight finishes under the old choice.
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(getEmbeddingModelId()).toBe(DEFAULT_EMBEDDING_MODEL)
  engine.release()
  expect(await first).toHaveLength(384)
  await switched
  expect(getEmbeddingModelId()).toBe(NEXT_MODEL)
  expect(
    JSON.parse(fs.readFileSync(path.join(profile.dir, 'embedding-model.json'), 'utf8'))
  ).toMatchObject({ id: NEXT_MODEL })

  // The same service embeds with the chosen model on request: nothing was unloaded or restarted.
  await expect(
    embeddings.embed(['a', 'b'], { model: getEmbeddingModelId() })
  ).resolves.toHaveLength(2)
  expect(engine.requests().at(-1)).toMatchObject({ model: NEXT_FILE, input: ['a', 'b'] })
  expect(await (await ogai()).loaded()).toHaveLength(2)

  // An embedding with no corpus of its own keeps the default embedder.
  await embeddings.generateEmbedding('second')
  expect(engine.requests().at(-1)).toMatchObject({ model: DEFAULT_FILE, input: ['second'] })
})
