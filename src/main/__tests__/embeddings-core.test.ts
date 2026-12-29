import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { configureRuntime } from '../runtime-env'
import { addModelScanFolder } from '../model-storage-choice'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The ONNX library is the boundary: our settings, residency, env and device ladder run for real.
const host = vi.hoisted(() => ({
  pipeline: vi.fn(),
  env: {} as Record<string, unknown>,
  reranker: vi.fn()
}))
vi.mock('@huggingface/transformers', () => ({
  pipeline: host.pipeline,
  env: host.env,
  AutoTokenizer: {
    from_pretrained: async (source: string) => (host.reranker(source), () => ({}))
  },
  AutoModelForSequenceClassification: {
    from_pretrained: async (source: string) => (
      host.reranker(source),
      Object.assign(async () => ({ logits: { sigmoid: () => ({ tolist: () => [[0.9]] }) } }), {
        dispose: async () => {}
      })
    )
  }
}))

import { disposeEmbeddingModel, rerankPassages } from '../embeddings-core'

let profile: string
let selected: string
beforeEach(() => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-embedding-fallback-'))
  selected = path.join(profile, 'models')
  fs.mkdirSync(selected)
  configureRuntime({ dataDir: profile, modelsDir: selected })
})
afterEach(async () => {
  await disposeEmbeddingModel()
  host.pipeline.mockReset()
  vi.unstubAllEnvs()
  configureRuntime({ dataDir: undefined, modelsDir: undefined })
  fs.rmSync(profile, { recursive: true, force: true })
})

it('loads embeddings from a scan folder while the chosen folder is offline', async () => {
  const scan = path.join(profile, 'scan')
  const packageRoot = path.join(scan, '.cache/Xenova/all-MiniLM-L6-v2')
  for (const name of [
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'onnx/model.onnx'
  ]) {
    const file = path.join(packageRoot, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'synthetic model data')
  }
  addModelScanFolder(profile, scan)
  fs.rmdirSync(selected)
  host.pipeline.mockResolvedValue(
    Object.assign(
      // A transformers.js Tensor: one row per text.
      vi.fn(async () => ({ data: new Float32Array([0.25, 0.5]), tolist: () => [[0.25, 0.5]] })),
      { dispose: vi.fn() }
    )
  )
  const { embeddings } = await import('../embeddings')
  await expect(embeddings.generateEmbedding('memory query')).resolves.toEqual([0.25, 0.5])
  expect(host.pipeline).toHaveBeenCalledWith(
    'feature-extraction',
    fs.realpathSync(packageRoot),
    expect.objectContaining({ local_files_only: true })
  )
  // A local package is read-only: nothing may be fetched or cached beside it.
  expect(host.env).toMatchObject({ allowRemoteModels: false, useFSCache: false })
  expect(fs.existsSync(selected)).toBe(false)
})

it('opens a downloaded re-ranker by its folder', async () => {
  const packageRoot = path.join(selected, '.cache/Xenova/ms-marco-MiniLM-L-6-v2')
  for (const name of [
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'onnx/model_quantized.onnx'
  ]) {
    const file = path.join(packageRoot, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'synthetic model data')
  }
  await expect(rerankPassages('question', ['passage'], selected)).resolves.toEqual([0.9])
  // Local-only reads look for a model name beside the download cache, never in it.
  expect(host.reranker.mock.calls).toEqual([
    [fs.realpathSync(packageRoot)],
    [fs.realpathSync(packageRoot)]
  ])
})
