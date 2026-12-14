import { afterAll, expect, it, vi } from 'vitest'
import { startFakeDownloadHost } from './harness/fake-download-host'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'og-embedding-setup-'))
process.env.OFFGRID_EMBEDDING_SETUP_TEST_DIR = profile
import { configureRuntime } from '../runtime-env'
import { getEmbeddingSetupModel, downloadEmbeddingModel } from '../embedding-setup-download'
import { saveEmbeddingModelId } from '../embedding-model-choice'

// The real runtime paths, pointed at a synthetic profile.
fs.mkdirSync(path.join(profile, 'models'))
configureRuntime({ dataDir: profile, modelsDir: path.join(profile, 'models') })

afterAll(() => {
  fs.rmSync(profile, { recursive: true, force: true })
  delete process.env.OFFGRID_EMBEDDING_SETUP_TEST_DIR
})

it('reports real catalog bytes and cached install state without changing the active model', () => {
  // Multilingual E5 Small is the retrieval engine's default (26e8e9dc2).
  const model = getEmbeddingSetupModel()
  expect(model?.id).toBe('Xenova/multilingual-e5-small')
  expect(model?.files.map((file) => file.name)).toEqual([
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'onnx/model.onnx'
  ])
  expect(model?.totalBytes).toBe(487_352_364)
  expect(model?.remainingBytes).toBe(model?.totalBytes)
  expect(model?.installed).toBe(false)

  saveEmbeddingModelId('custom/my-embedding', 768)
  expect(getEmbeddingSetupModel()).toBeNull()
})

it('honors cancellation before it starts a network download', async () => {
  saveEmbeddingModelId('Xenova/all-MiniLM-L6-v2', 384)
  // The network boundary: Hugging Face is a local host that records every request it gets.
  const host = await startFakeDownloadHost({})
  vi.stubGlobal('fetch', host.fetchFor('https://huggingface.co'))
  const controller = new AbortController()
  controller.abort()
  try {
    await expect(
      downloadEmbeddingModel('Xenova/all-MiniLM-L6-v2', undefined, controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(host.requests).toEqual([])

    // The same call without a cancel does reach the host (which has no such file).
    await expect(downloadEmbeddingModel('Xenova/all-MiniLM-L6-v2')).rejects.toThrow('is no longer on Hugging Face')
    expect(host.requests[0]?.path).toMatch(/^\/Xenova\/all-MiniLM-L6-v2\/resolve\/main\//)
  } finally {
    vi.unstubAllGlobals()
    await host.close()
  }
})
