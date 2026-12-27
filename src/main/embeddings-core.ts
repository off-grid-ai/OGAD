import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  mean_pooling,
  pipeline,
  type FeatureExtractionPipeline,
  type PreTrainedModel,
  type PreTrainedTokenizer,
  type Tensor
} from '@huggingface/transformers'
import { modelReadDirectories, resolveTransformersPackage } from './model-paths'
import { requireModelStorage } from './runtime-env'
import { configureTransformersEnv } from './embeddings-env'
import { loadWithOnnxFallback, type LoadedOnnxRuntime } from './onnx-device'
import { NPU_MODEL_FILE, prepareNpuModel } from './onnx-fp16-safe'
import { QNN_SEQUENCE_LENGTH, qnnSessionOptions } from './onnx-qnn'
import type { OnnxDevice } from '@offgrid/models'
import { DOCUMENT_RERANKER } from './embedding-models'
export {
  DEFAULT_EMBEDDER,
  DOCUMENT_EMBEDDER,
  DOCUMENT_EMBEDDER_SPEC,
  DOCUMENT_RERANKER,
  type EmbedderSpec
} from './embedding-models'

/**
 * Text -> vector. The actual inference, owned in ONE place.
 *
 * It runs in two contexts and must behave identically in both: the worker thread (production, where
 * keeping native ONNX inference off the main thread is the whole point - see embeddings-worker.ts), and
 * in-process, where there is no built worker to spawn. Sharing the implementation is what keeps the
 * second path honest: the alternative was a second copy that could drift from the one users run.
 *
 * Pipelines are cached per process, per model and per device ladder, because loading one is the
 * expensive part. A request that asks for the NPU (a /v1/run plan) gets its own copy beside the default.
 */
const pipes = new Map<string, Promise<LoadedOnnxRuntime<FeatureExtractionPipeline, OnnxDevice>>>()
let activeDevice: OnnxDevice | null = null
let activeFallback: string | undefined
let activeRerankerDevice: OnnxDevice | null = null
let activeRerankerFallback: string | undefined
let qnnPlugin: string | null = null

/** Qualcomm's QNN plugin (onnx-qnn.ts), set by the host on a Windows arm64 build that carries it. */
export function setQnnPluginPath(plugin: string | null): void {
  qnnPlugin = plugin
}

export function embeddingDevice(): OnnxDevice | null {
  return activeDevice
}

/** Why the last embedding ran where it did and not on an earlier device of its ladder. */
export function embeddingFallback(): string | undefined {
  return activeFallback
}

/** Where the re-ranker runs: its own load may have settled on another device than the search model's. */
export function rerankerDevice(): OnnxDevice | null {
  return activeRerankerDevice
}

export function rerankerFallback(): string | undefined {
  return activeRerankerFallback
}

/** NPU load options: the folder's fp16-safe full-precision copy, fixed shapes, nothing moved to the CPU. */
function npuOptions(folder: string | null): { folder: string; options: Record<string, unknown> } {
  if (!qnnPlugin) throw new Error('This build has no QNN plugin for the NPU.')
  if (!folder)
    throw new Error(
      'The NPU needs the full-precision model file (onnx/model.onnx), and it is not on this computer.'
    )
  prepareNpuModel(folder)
  return {
    folder,
    options: {
      device: 'cpu',
      dtype: 'fp32',
      model_file_name: NPU_MODEL_FILE,
      local_files_only: true,
      session_options: qnnSessionOptions(qnnPlugin)
    }
  }
}

/** The tokenizer's fixed-length form of one input, as the NPU takes it. */
const NPU_TOKENS = {
  padding: 'max_length',
  max_length: QNN_SEQUENCE_LENGTH,
  truncation: true
} as const

/** Called after serialized inference when the model is configured on demand. */
export async function disposeEmbeddingModel(): Promise<void> {
  const loaded = [...pipes.values()]
  pipes.clear()
  activeDevice = null
  for (const pipe of loaded) await (await pipe.catch(() => null))?.runtime.dispose()
  const rerankers = [...rerankerLoading.values()]
  rerankerLoading.clear()
  activeRerankerDevice = null
  for (const reranker of rerankers)
    await (await reranker.catch(() => null))?.model.runtime.dispose()
}

interface LoadedReranker {
  tokenizer: PreTrainedTokenizer
  model: LoadedOnnxRuntime<PreTrainedModel, OnnxDevice>
}
const rerankerLoading = new Map<string, Promise<LoadedReranker>>()

/**
 * ONNX Runtime's CPU memory pool plans one block for a whole pass. On the second pass of a large batch
 * that block is bigger than Electron allows in one allocation, and the helper stops (exit code 133).
 * Without the pool: as fast, and half the memory (32 full-length passages, e5-small: 0.9 GB, not 1.8).
 */
const SESSION = { session_options: { enableCpuMemArena: false } }

/** The folder that holds the quantized weights, or null when the model still has to download. */
function prepareModel(id: string, modelsDir: string, readDirectories: string[]): string | null {
  const cached = resolveTransformersPackage(id, 'model_quantized.onnx', readDirectories)
  if (!cached && process.env.OFFGRID_EMBEDDINGS_OFFLINE !== '1') requireModelStorage()
  configureTransformersEnv(modelsDir, !!cached)
  return cached
}

/**
 * Vectors for several texts with one model, in one forward pass. Document passages are close in
 * length, so padding costs little: measured 81 ms a passage batched against 186 ms one by one
 * (MiniLM fp32 on CPU, 1,000-character passages, app under load), with the same vectors (max
 * difference 1.5e-7). `onReady` hears the device once, when the model first loads.
 */
export async function embedTexts(
  texts: string[],
  model: string,
  modelsDir: string,
  onReady?: (device: string, reason?: string) => void,
  devices: OnnxDevice[] = ['cpu'],
  readDirectories = modelReadDirectories()
): Promise<number[][]> {
  if (!texts.length) return []
  const loaded = await loadPipeline(model, modelsDir, onReady, devices, readDirectories)
  activeDevice = loaded.device
  activeFallback = loaded.fallbackReason
  if (loaded.device === 'qnn') return embedOnNpu(loaded.runtime, texts)
  const output = await loaded.runtime(texts, { pooling: 'mean', normalize: true })
  return output.tolist() as number[][]
}

/** One text at a time at the NPU's fixed length; the same pooling as the pipeline's. */
async function embedOnNpu(pipe: FeatureExtractionPipeline, texts: string[]): Promise<number[][]> {
  const vectors: number[][] = []
  for (const text of texts) {
    const inputs = pipe.tokenizer(text, NPU_TOKENS)
    const outputs = (await pipe.model(inputs)) as Record<string, Tensor>
    const hidden = outputs.last_hidden_state ?? outputs.logits ?? outputs.token_embeddings
    if (!hidden) throw new Error('The model gave no token states to pool.')
    vectors.push(
      ...(mean_pooling(hidden, inputs.attention_mask).normalize(2, -1).tolist() as number[][])
    )
  }
  return vectors
}

/** The model's pipeline: full-precision weights when present, else quantized; downloads on first use. */
function loadPipeline(
  model: string,
  modelsDir: string,
  onReady: ((device: string, reason?: string) => void) | undefined,
  devices: OnnxDevice[],
  readDirectories: string[]
): Promise<LoadedOnnxRuntime<FeatureExtractionPipeline, OnnxDevice>> {
  const key = `${model}|${devices.join(',')}`
  const loaded = pipes.get(key)
  if (loaded) return loaded
  const fp32 = resolveTransformersPackage(model, 'model.onnx', readDirectories)
  const cached = fp32 ?? resolveTransformersPackage(model, 'model_quantized.onnx', readDirectories)
  // Local-only reads must not require writable storage. Guard only an explicit
  // folder choice when the pipeline can download; default storage is created lazily.
  if (!cached && process.env.OFFGRID_EMBEDDINGS_OFFLINE !== '1') requireModelStorage()
  configureTransformersEnv(modelsDir, !!cached)
  const loading = loadWithOnnxFallback<FeatureExtractionPipeline, OnnxDevice>(async (device) => {
    if (device === 'qnn') {
      const npu = npuOptions(fp32)
      return pipeline('feature-extraction', npu.folder, npu.options)
    }
    return pipeline('feature-extraction', cached ?? model, {
      device,
      ...SESSION,
      ...(cached ? { local_files_only: true, ...(fp32 ? {} : { dtype: 'q8' as const }) } : {})
    })
  }, embeddingDevices(devices)).then((result) => {
    onReady?.(result.device, result.fallbackReason)
    return result
  })
  loading.catch(() => {
    if (pipes.get(key) === loading) pipes.delete(key)
  })
  pipes.set(key, loading)
  return loading
}

/** Relevance of each passage to the query (sigmoid of the cross-encoder logit), same order. */
export async function rerankPassages(
  query: string,
  passages: string[],
  modelsDir: string,
  devices: OnnxDevice[] = ['cpu'],
  readDirectories = modelReadDirectories()
): Promise<number[]> {
  if (!passages.length) return []
  const key = devices.join(',')
  let loading = rerankerLoading.get(key)
  if (!loading) {
    const cached = prepareModel(DOCUMENT_RERANKER, modelsDir, readDirectories)
    // By folder once it is on disk: local-only reads do not look in the download cache by model name.
    const source = cached ?? DOCUMENT_RERANKER
    const options = cached ? { local_files_only: true } : {}
    const fp32 = resolveTransformersPackage(DOCUMENT_RERANKER, 'model.onnx', readDirectories)
    loading = Promise.all([
      AutoTokenizer.from_pretrained(source, options),
      loadWithOnnxFallback<PreTrainedModel, OnnxDevice>(async (device) => {
        if (device === 'qnn') {
          const npu = npuOptions(fp32)
          return AutoModelForSequenceClassification.from_pretrained(npu.folder, npu.options)
        }
        return AutoModelForSequenceClassification.from_pretrained(source, {
          device,
          dtype: 'q8',
          ...SESSION,
          ...options
        })
      }, embeddingDevices(devices))
    ]).then(([tokenizer, model]) => ({ tokenizer, model }))
    const started = loading
    started.catch(() => {
      if (rerankerLoading.get(key) === started) rerankerLoading.delete(key)
    })
    rerankerLoading.set(key, started)
  }
  const { tokenizer, model: loaded } = await loading
  activeRerankerDevice = loaded.device
  activeRerankerFallback = loaded.fallbackReason
  const model = loaded.runtime
  if (loaded.device === 'qnn') {
    const scores: number[] = []
    for (const passage of passages) {
      const { logits } = await model(tokenizer(query, { text_pair: passage, ...NPU_TOKENS }))
      scores.push((logits.sigmoid().tolist() as number[][])[0]?.[0] ?? 0)
    }
    return scores
  }
  const scores: number[] = []
  // Small groups keep padding low; the model reads query and passage together.
  for (let i = 0; i < passages.length; i += 6) {
    const group = passages.slice(i, i + 6)
    const inputs = tokenizer(new Array(group.length).fill(query), {
      text_pair: group,
      padding: true,
      truncation: true
    })
    const { logits } = await model(inputs)
    const values = (logits.sigmoid().tolist() as number[][]).map((row) => row[0] ?? 0)
    scores.push(...values)
  }
  return scores
}

/** The host supplies the shared policy result to both execution paths. */
function embeddingDevices(devices: OnnxDevice[]): OnnxDevice[] {
  return devices
}
