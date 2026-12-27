// @vitest-environment node
/**
 * Search and re-ranking on the Snapdragon NPU. ONNX Runtime is the boundary (the NPU exists only on a
 * Snapdragon X): the pipeline loader stands in for it, and answers or refuses as the QNN plugin does.
 * Our ladder, the fp16-safe model copy, the fixed-length inputs and the fallback reason run for real.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { onnx } from 'onnx-proto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { configureRuntime } from '../runtime-env'

const host = vi.hoisted(() => ({
  pipeline: vi.fn(),
  env: {} as Record<string, unknown>,
  tokenized: [] as unknown[]
}))
vi.mock('@huggingface/transformers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@huggingface/transformers')>()
  return {
    pipeline: host.pipeline,
    env: host.env,
    mean_pooling: actual.mean_pooling,
    AutoTokenizer: { from_pretrained: async () => () => ({}) },
    AutoModelForSequenceClassification: { from_pretrained: async () => ({}) }
  }
})

const { Tensor } = await import('@huggingface/transformers').then(() =>
  vi.importActual<typeof import('@huggingface/transformers')>('@huggingface/transformers')
)
const { disposeEmbeddingModel, embedTexts, embeddingDevice, embeddingFallback, setQnnPluginPath } =
  await import('../embeddings-core')

const MODEL = 'Xenova/all-MiniLM-L6-v2'
let profile = ''
let folder = ''

/** A real one-node ONNX file holding the float32-min mask constant the NPU cannot take. */
function writeModel(file: string): void {
  const raw = new Uint8Array(4)
  new DataView(raw.buffer).setFloat32(0, -3.4028234663852886e38, true)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    onnx.ModelProto.encode({
      irVersion: 8,
      opsetImport: [{ domain: '', version: 17 }],
      graph: {
        name: 'm',
        node: [
          {
            opType: 'Constant',
            output: ['big'],
            attribute: [{ name: 'value', type: 4, t: { dataType: 1, rawData: raw } }]
          }
        ],
        output: [{ name: 'big' }]
      }
    }).finish()
  )
}

/** A pipeline as the NPU path uses it: the tokenizer pads to the fixed length, the model returns states. */
function npuPipeline(): unknown {
  const pipe = Object.assign(vi.fn(), {
    tokenizer: (text: string, options: unknown) => {
      host.tokenized.push({ text, options })
      return { attention_mask: new Tensor('int64', BigInt64Array.from([1n, 1n, 0n]), [1, 3]) }
    },
    model: async () => ({
      last_hidden_state: new Tensor('float32', Float32Array.from([3, 0, 1, 0, 9, 9]), [1, 3, 2])
    }),
    dispose: vi.fn()
  })
  return pipe
}

beforeEach(() => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-embeddings-npu-'))
  folder = path.join(profile, 'models', MODEL)
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, name), '{}')
  }
  writeModel(path.join(folder, 'onnx', 'model.onnx'))
  configureRuntime({ dataDir: profile, modelsDir: path.join(profile, 'models') })
  host.tokenized.length = 0
})
afterEach(async () => {
  await disposeEmbeddingModel()
  setQnnPluginPath(null)
  host.pipeline.mockReset()
  configureRuntime({ dataDir: undefined, modelsDir: undefined })
  fs.rmSync(profile, { recursive: true, force: true })
})

const root = (): string => path.join(profile, 'models')
const roots = (): string[] => [root()]

it('runs on the NPU from an fp16-safe copy, one fixed-length text at a time', async () => {
  setQnnPluginPath('C:\\app\\qnn\\onnxruntime_providers_qnn.dll')
  host.pipeline.mockImplementation(async (_task, _source, options) => {
    expect(options).toMatchObject({
      device: 'cpu',
      dtype: 'fp32',
      model_file_name: 'model_npu',
      session_options: {
        executionProviders: [
          {
            name: 'qnn',
            pluginPath: 'C:\\app\\qnn\\onnxruntime_providers_qnn.dll',
            enableFp16Precision: true
          }
        ],
        freeDimensionOverrides: { batch_size: 1, sequence_length: 256 },
        extra: { session: { disable_cpu_ep_fallback: '1' } }
      }
    })
    return npuPipeline()
  })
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
  expect(host.tokenized).toEqual([
    { text: 'first', options: { padding: 'max_length', max_length: 256, truncation: true } },
    { text: 'second', options: { padding: 'max_length', max_length: 256, truncation: true } }
  ])
  expect(embeddingDevice()).toBe('qnn')
  expect(embeddingFallback()).toBeUndefined()
  const npuCopy = onnx.ModelProto.decode(
    fs.readFileSync(path.join(folder, 'onnx', 'model_npu.onnx'))
  )
  const value = npuCopy.graph?.node?.[0]?.attribute?.[0]?.t?.rawData
  if (!value) throw new Error('the copy lost its constant')
  expect(new DataView(value.buffer, value.byteOffset, 4).getFloat32(0, true)).toBe(-1e4)
})

it('moves to the next device with the reason when the NPU does not start', async () => {
  setQnnPluginPath('C:\\app\\qnn\\onnxruntime_providers_qnn.dll')
  host.pipeline.mockImplementation(async (_task, _source, options) => {
    if (options.session_options?.executionProviders?.[0]?.name === 'qnn') {
      throw new Error('No Qualcomm NPU device was found for the QNN plugin.')
    }
    return Object.assign(async () => ({ tolist: () => [[0.6, 0.8]] }), { dispose: vi.fn() })
  })
  await expect(
    embedTexts(['q'], MODEL, root(), undefined, ['qnn', 'cpu'], roots())
  ).resolves.toEqual([[0.6, 0.8]])
  expect(embeddingDevice()).toBe('cpu')
  expect(embeddingFallback()).toBe('qnn: No Qualcomm NPU device was found for the QNN plugin.')
})

it('says so when the build has no QNN plugin, and the default ladder keeps its own pipeline', async () => {
  host.pipeline.mockResolvedValue(
    Object.assign(async () => ({ tolist: () => [[1, 0]] }), { dispose: vi.fn() })
  )
  await embedTexts(['q'], MODEL, root(), undefined, ['qnn', 'cpu'], roots())
  expect(embeddingFallback()).toBe('qnn: This build has no QNN plugin for the NPU.')
  await embedTexts(['q'], MODEL, root(), undefined, ['cpu'], roots())
  expect(embeddingFallback()).toBeUndefined()
  expect(host.pipeline).toHaveBeenCalledTimes(2)
})
