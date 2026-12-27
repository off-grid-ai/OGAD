// @vitest-environment node
/**
 * Search and re-ranking on the Snapdragon NPU. ONNX Runtime and Transformers.js are the boundary (the NPU
 * exists only on a Snapdragon X): they stand in for the QNN plugin and the CPU pipeline, and answer as
 * they do. Our ladder, the chip's compiled model on disk, the int32 fixed-length inputs, the pooling and
 * the fallback reason run for real.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { configureRuntime } from '../runtime-env'

const host = vi.hoisted(() => ({
  pipeline: vi.fn(),
  rerankerModel: vi.fn(),
  env: {} as Record<string, unknown>,
  tokenized: [] as unknown[],
  sessions: [] as { file: string; options: unknown }[],
  feeds: [] as Record<string, { type: string; data: unknown; dims: readonly number[] }>[],
  output: { data: Float32Array.from([0]), dims: [1, 1] as number[] }
}))
vi.mock('@huggingface/transformers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@huggingface/transformers')>()
  const tokenizer = (text: string, options: unknown): Record<string, unknown> => {
    host.tokenized.push({ text, options })
    return {
      input_ids: new actual.Tensor('int64', BigInt64Array.from([101n, 7n, 0n]), [1, 3]),
      attention_mask: new actual.Tensor('int64', BigInt64Array.from([1n, 1n, 0n]), [1, 3])
    }
  }
  return {
    pipeline: host.pipeline,
    env: host.env,
    mean_pooling: actual.mean_pooling,
    Tensor: actual.Tensor,
    AutoTokenizer: { from_pretrained: async () => tokenizer },
    AutoModelForSequenceClassification: { from_pretrained: host.rerankerModel }
  }
})
vi.mock('onnxruntime-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('onnxruntime-node')>()
  return {
    Tensor: actual.Tensor,
    InferenceSession: {
      create: async (file: string, options: unknown) => {
        host.sessions.push({ file, options })
        return {
          inputNames: ['input_ids', 'attention_mask'],
          outputNames: ['output_0'],
          run: async (feeds: (typeof host.feeds)[number]) => {
            host.feeds.push(feeds)
            return { output_0: host.output }
          },
          release: async () => {}
        }
      }
    }
  }
})

const {
  disposeEmbeddingModel,
  embedTexts,
  embeddingDevice,
  embeddingFallback,
  rerankPassages,
  rerankerDevice,
  rerankerFallback,
  setQnnPluginPath
} = await import('../embeddings-core')

const MODEL = 'Xenova/all-MiniLM-L6-v2'
const RERANKER = 'Xenova/ms-marco-MiniLM-L-6-v2'
const PLUGIN = 'C:\\app\\qnn\\onnxruntime_providers_qnn.dll'
const SOC = 'snapdragon-x2-elite'
let profile = ''

/** A downloaded model folder; with `compiled`, also its NPU copy for the X2 Elite as AI Hub makes it. */
function writeModel(id: string, compiled: boolean): string {
  const folder = path.join(profile, 'models', id)
  fs.mkdirSync(path.join(folder, 'onnx'), { recursive: true })
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json'])
    fs.writeFileSync(path.join(folder, name), '{}')
  fs.writeFileSync(path.join(folder, 'onnx', 'model_quantized.onnx'), 'weights')
  if (compiled) {
    const dir = path.join(folder, 'onnx', 'qnn', SOC)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'model.onnx'), 'EPContext')
    fs.writeFileSync(path.join(dir, 'model.bin'), 'context binary')
  }
  return folder
}

beforeEach(() => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-embeddings-npu-'))
  configureRuntime({ dataDir: profile, modelsDir: path.join(profile, 'models') })
  host.tokenized.length = 0
  host.sessions.length = 0
  host.feeds.length = 0
})
afterEach(async () => {
  await disposeEmbeddingModel()
  setQnnPluginPath(null)
  host.pipeline.mockReset()
  host.rerankerModel.mockReset()
  configureRuntime({ dataDir: undefined, modelsDir: undefined })
  fs.rmSync(profile, { recursive: true, force: true })
})

const root = (): string => path.join(profile, 'models')
const roots = (): string[] => [root()]

it("runs search on the NPU from the chip's compiled model, int32 and fixed-length, nothing on the CPU", async () => {
  const folder = writeModel(MODEL, true)
  setQnnPluginPath(PLUGIN, SOC)
  host.output = { data: Float32Array.from([3, 0, 1, 0, 9, 9]), dims: [1, 3, 2] }
  const vectors = await embedTexts(
    ['first', 'second'],
    MODEL,
    root(),
    undefined,
    ['qnn', 'dml', 'cpu'],
    roots()
  )
  // Mean of the two real tokens ([3,0] and [1,0]) is [2,0]; normalized, [1,0]. The padded token is ignored.
  expect(vectors).toEqual([
    [1, 0],
    [1, 0]
  ])
  expect(host.sessions).toEqual([
    {
      file: path.join(folder, 'onnx', 'qnn', SOC, 'model.onnx'),
      options: {
        executionProviders: [{ name: 'qnn', pluginPath: PLUGIN, backendType: 'htp' }],
        extra: { session: { disable_cpu_ep_fallback: '1' } },
        enableCpuMemArena: false
      }
    }
  ])
  expect(host.feeds).toHaveLength(2)
  expect(host.feeds[0]?.input_ids?.type).toBe('int32')
  expect(Array.from(host.feeds[0]?.input_ids?.data as Int32Array)).toEqual([101, 7, 0])
  expect(host.feeds[0]?.attention_mask?.dims).toEqual([1, 3])
  expect(host.tokenized).toEqual([
    { text: 'first', options: { padding: 'max_length', max_length: 256, truncation: true } },
    { text: 'second', options: { padding: 'max_length', max_length: 256, truncation: true } }
  ])
  expect(host.pipeline).not.toHaveBeenCalled()
  expect(embeddingDevice()).toBe('qnn')
  expect(embeddingFallback()).toBeUndefined()
})

it('says the NPU model is not downloaded, and searches on the next device, when the chip has no compiled copy', async () => {
  writeModel(MODEL, false)
  setQnnPluginPath(PLUGIN, SOC)
  host.pipeline.mockResolvedValue(
    Object.assign(async () => ({ tolist: () => [[0.6, 0.8]] }), { dispose: vi.fn() })
  )
  await expect(
    embedTexts(['q'], MODEL, root(), undefined, ['qnn', 'cpu'], roots())
  ).resolves.toEqual([[0.6, 0.8]])
  expect(host.sessions).toEqual([])
  expect(embeddingDevice()).toBe('cpu')
  expect(embeddingFallback()).toBe('qnn: NPU model not downloaded')
})

it('treats a compiled copy for another Snapdragon generation as not downloaded', async () => {
  writeModel(MODEL, true)
  setQnnPluginPath(PLUGIN, 'snapdragon-x-elite')
  host.pipeline.mockResolvedValue(
    Object.assign(async () => ({ tolist: () => [[1, 0]] }), { dispose: vi.fn() })
  )
  await embedTexts(['q'], MODEL, root(), undefined, ['qnn', 'cpu'], roots())
  expect(host.sessions).toEqual([])
  expect(embeddingFallback()).toBe('qnn: NPU model not downloaded')
})

it('says so when the build has no QNN plugin, and the default ladder keeps its own pipeline', async () => {
  writeModel(MODEL, true)
  host.pipeline.mockResolvedValue(
    Object.assign(async () => ({ tolist: () => [[1, 0]] }), { dispose: vi.fn() })
  )
  await embedTexts(['q'], MODEL, root(), undefined, ['qnn', 'cpu'], roots())
  expect(embeddingFallback()).toBe('qnn: This build has no QNN plugin for the NPU.')
  await embedTexts(['q'], MODEL, root(), undefined, ['cpu'], roots())
  expect(embeddingFallback()).toBeUndefined()
  expect(host.pipeline).toHaveBeenCalledTimes(2)
})

it("re-ranks on the NPU from the chip's compiled model: the sigmoid of its logit, one pair at a time", async () => {
  const folder = writeModel(RERANKER, true)
  setQnnPluginPath(PLUGIN, SOC)
  host.output = { data: Float32Array.from([0]), dims: [1, 1] }
  await expect(
    rerankPassages('query', ['a', 'b'], root(), ['qnn', 'cpu'], roots())
  ).resolves.toEqual([0.5, 0.5])
  expect(host.sessions.map((s) => s.file)).toEqual([
    path.join(folder, 'onnx', 'qnn', SOC, 'model.onnx')
  ])
  expect(host.feeds).toHaveLength(2)
  expect(host.feeds[1]?.input_ids?.type).toBe('int32')
  expect(host.tokenized[1]).toEqual({
    text: 'query',
    options: { text_pair: 'b', padding: 'max_length', max_length: 256, truncation: true }
  })
  expect(host.rerankerModel).not.toHaveBeenCalled()
  expect(rerankerDevice()).toBe('qnn')
  expect(rerankerFallback()).toBeUndefined()
})

it('re-ranks on the next device with the reason when the NPU model is not downloaded', async () => {
  writeModel(RERANKER, false)
  setQnnPluginPath(PLUGIN, SOC)
  const { Tensor } = await vi.importActual<typeof import('@huggingface/transformers')>(
    '@huggingface/transformers'
  )
  host.rerankerModel.mockResolvedValue(
    Object.assign(async () => ({ logits: new Tensor('float32', Float32Array.from([0]), [1, 1]) }), {
      dispose: vi.fn()
    })
  )
  await expect(rerankPassages('query', ['a'], root(), ['qnn', 'cpu'], roots())).resolves.toEqual([
    0.5
  ])
  expect(host.sessions).toEqual([])
  expect(rerankerDevice()).toBe('cpu')
  expect(rerankerFallback()).toBe('qnn: NPU model not downloaded')
})
