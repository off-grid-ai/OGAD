// Search on OGAI-E: a vector for each text, and a score for each passage, through the one ogai().run call. The engine
// picks the chip and loads the model; callers name the model by its file.
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { EngineDevice, Ogai, RanOn } from '@ogai/sdk'
import { ogai, ogaiRunning } from '../ogai'

type SearchJob = 'embeddings' | 'reranking'

export interface SearchAnswer<T> {
  result: T
  /** The chip the engine says did the work. */
  device: string
  /** Why it was not a better chip, or the one that was asked for. */
  moved?: string
}

export interface SearchCall {
  /** The chip a person chose. It goes first; when it can't run the model, OGAI-E takes the next one and says why. */
  chip?: string
  signal?: AbortSignal
}
const settings = ({
  chip,
  signal
}: SearchCall): { provider?: { prefer_devices: EngineDevice[] }; signal?: AbortSignal } => ({
  ...(chip ? { provider: { prefer_devices: [chip as EngineDevice] } } : {}),
  signal
})
const reasonIn = (ranOn: RanOn): string | undefined => ranOn.fallback_from[0]?.reason

/** The search models each running OGAI-E knows. A new one, after the engines change, is told again. */
const listed = new WeakMap<Ogai, Map<string, string>>()

/** OGAI-E's name for a model file: the model's own, and which copy of it, since a listed model keeps its files. */
function nameOf(file: string): string {
  const model = path.basename(path.dirname(path.dirname(file)))
  return `${model}-${createHash('sha256').update(file).digest('hex').slice(0, 8)}`
}

async function modelAt(ai: Ogai, file: string, job: SearchJob): Promise<string> {
  const known = listed.get(ai) ?? new Map<string, string>()
  listed.set(ai, known)
  const name = known.get(file) ?? nameOf(file)
  if (!known.has(file)) {
    await ai.pull(name, { recipe: 'onnxruntime', labels: [job], checkpoint: file })
    known.set(file, name)
  }
  return name
}

/**
 * One vector for each text, in order. A text too long for the model is cut the way it always was here, without its
 * end token, so indexes people already have keep matching.
 */
export async function embedOnOgai(
  file: string,
  texts: string[],
  call: SearchCall = {}
): Promise<SearchAnswer<number[][]>> {
  const ai = await ogai()
  const model = await modelAt(ai, file, 'embeddings')
  const { vectors, ran_on } = await ai.run({
    type: 'embed',
    model,
    input: { input: texts, keep_end_token: false },
    ...settings(call)
  })
  if (vectors.length !== texts.length) throw new Error('Some texts came back without a vector.')
  return { result: vectors, device: ran_on.device, moved: reasonIn(ran_on) }
}

/** The model's own score for each passage, in order: higher answers the question better. */
export async function scoreOnOgai(
  file: string,
  query: string,
  passages: readonly string[],
  call: SearchCall = {}
): Promise<SearchAnswer<number[]>> {
  const ai = await ogai()
  const model = await modelAt(ai, file, 'reranking')
  const { results, ran_on } = await ai.run({
    type: 'rerank',
    model,
    input: { query, documents: [...passages] },
    ...settings(call)
  })
  if (results.length !== passages.length)
    throw new Error('Some passages came back without a score.')
  const scores = new Array<number>(passages.length)
  for (const { index, relevance_score } of results) scores[index] = relevance_score
  return { result: scores, device: ran_on.device, moved: reasonIn(ran_on) }
}

/** Frees these model files, for a person who keeps search in memory only while it is used. */
export async function freeOnOgai(files: Iterable<string>): Promise<void> {
  if (!ogaiRunning()) return
  const ai = await ogai()
  const known = listed.get(ai)
  const names = [...files].flatMap((file) => known?.get(file) ?? [])
  await Promise.all(names.map((name) => ai.unload(name)))
}
