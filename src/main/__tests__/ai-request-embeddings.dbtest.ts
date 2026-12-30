// Every embedding lands in the AI activity log with its vector, model, hardware and dimensions.
//
// The embedding service, the SDK, OGAI-E's server, the settings and the activity store all run for real on a synthetic
// profile. Two boundaries are faked: Electron (app paths, keychain) and the search engine program.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const profile = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => profile.dir, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

profile.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-ai-request-embeddings-'))
fs.mkdirSync(path.join(profile.dir, 'models'))

import { installFakeLlamaEngine } from './harness/fake-llama-engine'
import { installFakeSearchEngine, writeSearchModel } from './harness/fake-search-engine'
import { DEFAULT_EMBEDDER } from '../embedding-models'
import { stopOgai } from '../ogai'
import { configureRuntime } from '../runtime-env'
import { getDB } from '../database'
import { embeddings } from '../embeddings'
import {
  clearAIRequestLogs,
  flushAIRequestLogs,
  getAIRequestLog,
  initializeAIRequestLogs,
  listAIRequestLogs
} from '../ai-request-log-store'

configureRuntime({ dataDir: profile.dir, modelsDir: path.join(profile.dir, 'models') })
initializeAIRequestLogs()
installFakeLlamaEngine(path.join(profile.dir, 'bin'))
const engine = installFakeSearchEngine(path.join(profile.dir, 'bin'))
writeSearchModel(path.join(profile.dir, 'models'), DEFAULT_EMBEDDER.model)

/** The newest entry in the activity log, as the AI activity screen opens it. */
async function latestRecord(): Promise<ReturnType<typeof getAIRequestLog>> {
  await flushAIRequestLogs()
  const [newest] = listAIRequestLogs({ limit: 1 }).rows
  return newest ? getAIRequestLog(newest.id) : null
}

beforeEach(async () => {
  await clearAIRequestLogs()
})
afterAll(async () => {
  await flushAIRequestLogs()
  await embeddings.shutdown()
  await stopOgai()
  getDB().close()
  fs.rmSync(profile.dir, { recursive: true, force: true })
})

describe('embedding request records', () => {
  it('retains the vector, model, hardware and dimensions', async () => {
    const vector = await embeddings.generateEmbedding('local text')
    expect(Math.hypot(...vector)).toBeCloseTo(1, 5)
    expect(await latestRecord()).toMatchObject({
      modality: 'embedding',
      backend: 'CPU',
      status: 'completed',
      metrics: { dimensions: 384 },
      response: [vector],
      request: { text: 'local text' }
    })
  })
  it('records errors and lets the next request run', async () => {
    engine.fail('provider stopped')
    await expect(embeddings.generateEmbedding('first')).rejects.toThrow('provider stopped')
    expect(await latestRecord()).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('provider stopped')
    })
    await embeddings.init()
    expect(await latestRecord()).toMatchObject({ source: 'Embedding warm-up', status: 'completed' })
  })
})
