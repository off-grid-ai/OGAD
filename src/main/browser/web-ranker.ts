import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { PreTrainedModel, PreTrainedTokenizer } from '@huggingface/transformers'
import { dataDir, modelsDir } from '../runtime-env'

/**
 * The web page ranker: a MiniLM-L6 cross-encoder fine-tuned on the action data
 * (scripts/action-data/train/ranker.py), as ONNX. It scores each AX line for the current plan step;
 * @offgrid/use rankedPageView keeps the best lines. The files live in the app's own data folder
 * (local: a synced models folder, such as iCloud Drive, can offload a file the app reads on every
 * action), or else in the models folder:
 *   <data or models>/offgrid-web-ranker/{config.json, tokenizer.json, tokenizer_config.json, onnx/model.onnx}
 * Runs on the CPU: on macOS, CoreML ran MiniLM about 9x slower (embeddings-core.ts, measured).
 */
export const WEB_RANKER_ID = 'offgrid-web-ranker'
/** Pairs per model call: the page's candidate lines go in a few calls, not one per line. */
const BATCH = 64

let loading: Promise<{ tokenizer: PreTrainedTokenizer; model: PreTrainedModel }> | null = null

/** The folder that holds the ranker: the data folder first, then the models folder. */
function rankerRoot(): string | null {
  for (const root of [dataDir(), modelsDir()]) {
    if (existsSync(join(root, WEB_RANKER_ID, 'onnx', 'model.onnx'))) return root
  }
  return null
}

/**
 * The ranker served by llama.cpp (llama-server --reranking --pooling rank, the same model as GGUF):
 * one engine for every model. ONNX inside the app hung on long pages (25 Nov: a 303-line page never
 * returned, whatever the thread setting), so the server is used whenever it is set.
 */
function rankerServer(): string | null {
  return process.env.OFFGRID_WEB_RANKER_URL?.replace(/\/+$/, '') || null
}

export function webRankerInstalled(): boolean {
  return rankerServer() !== null || rankerRoot() !== null
}

/** A dropped connection is tried again (3 tries in all); an answer with an error status is not. One
 *  "fetch failed" among ~780k ranker calls stopped a whole run (27 Nov, 16 runs sharing the server). */
async function fetchRetrying(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetch(url, init)
    } catch (error) {
      if (attempt >= 3) throw error
      await new Promise((r) => setTimeout(r, 400 * attempt))
    }
  }
}

async function scoreOnServer(base: string, query: string, units: readonly string[]): Promise<number[]> {
  const response = await fetchRetrying(`${base}/v1/rerank`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // Cut like the in-app path (max_length 128 tokens): the served model's context is 512 tokens,
    // and one long line over it failed the whole call (26 Nov, flight_cancelled run 9: 516 tokens,
    // 400, the run stopped after the rebook and claim were done).
    body: JSON.stringify({ query: query.slice(0, 400), documents: units.map((u) => u.slice(0, 600)), top_n: units.length })
  })
  if (!response.ok) throw new Error(`The web page ranker at ${base} answered ${response.status}`)
  const body = (await response.json()) as { results?: { index: number; relevance_score: number }[] }
  const scores = new Array<number>(units.length).fill(-1e9)
  for (const r of body.results ?? []) scores[r.index] = r.relevance_score
  return scores
}

async function loadRanker(): Promise<{ tokenizer: PreTrainedTokenizer; model: PreTrainedModel }> {
  // Loaded on first use: transformers.js opens ONNX Runtime's native addon as it is imported, and
  // this module sits on the app's startup path, so a static import put ONNX on every app launch.
  const { AutoModelForSequenceClassification, AutoTokenizer, env } = await import(
    '@huggingface/transformers'
  )
  // localModelPath is shared with the embeddings: point it at the ranker only while it loads.
  const previous = env.localModelPath
  env.localModelPath = rankerRoot() ?? modelsDir()
  const options = { local_files_only: true }
  try {
    const [tokenizer, model] = await Promise.all([
      AutoTokenizer.from_pretrained(WEB_RANKER_ID, options),
      AutoModelForSequenceClassification.from_pretrained(WEB_RANKER_ID, {
        ...options,
        device: 'cpu',
        dtype: 'fp32'
        // ONNX's own thread settings: capping the threads (1 or 2) hung the ranker inside the app on
        // any page past one batch (25 Nov: a 303-line page never returned).
      })
    ])
    return { tokenizer, model }
  } finally {
    env.localModelPath = previous
  }
}

function load(): Promise<{ tokenizer: PreTrainedTokenizer; model: PreTrainedModel }> {
  if (!loading) {
    loading = loadRanker()
    loading.catch(() => {
      loading = null
    })
  }
  return loading
}

/** The ranker's score for each line (higher is more relevant to the query), same order. */
export async function scoreWebLines(query: string, units: readonly string[]): Promise<number[]> {
  if (!units.length) return []
  const server = rankerServer()
  if (server) return scoreOnServer(server, query, units)
  const { tokenizer, model } = await load()
  const scores: number[] = []
  for (let i = 0; i < units.length; i += BATCH) {
    const group = units.slice(i, i + BATCH)
    const inputs = tokenizer(new Array(group.length).fill(query), {
      text_pair: [...group],
      padding: true,
      truncation: true,
      max_length: 128
    })
    const { logits } = await model(inputs)
    scores.push(...(logits.tolist() as number[][]).map((row) => row[0] ?? -1e9))
  }
  return scores
}
