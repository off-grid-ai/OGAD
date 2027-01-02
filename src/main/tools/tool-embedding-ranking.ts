// Semantic tool routing: rank connector tools by EMBEDDING similarity to the
// user's message, so a tool matches on meaning ("what meetings do I have" → a
// "calendar events" tool) rather than only on shared words. This is the
// embedding-backed implementation of the routing seam; the lexical
// rankConnectorTools() stays as the fallback for when the embeddings backend
// isn't ready. Tool embeddings are cached by content hash (name+description
// rarely change), so across turns only the query is embedded fresh.

import {
  cacheToolExamples,
  chatCloseness,
  requestSentences,
  toolIntentExamples,
  toolIntents
} from './tool-intent'

export interface EmbedDeps {
  /** Returns a NORMALIZED embedding (so cosine similarity == dot product). */
  embed: (text: string) => Promise<number[]>
  /** The same for several texts in one call: uncached tools are embedded together when given. */
  embedMany?: (texts: string[]) => Promise<number[][]>
}

const MAX_RELEVANT_TOOLS = 6
const RELEVANCE_FLOOR = 0.24
/** A request this close to one the chat answers itself needs a clearer tool. "Write a long story about a fox" is 0.54
 *  from a chat answer and 0.27 from read_screen, and a small model offered that tool refused the story; "reply to the
 *  email on my screen" is 0.29 from it. */
const CHAT_ANSWER = 0.5
const RELEVANCE_FLOOR_IN_CHAT = 0.28
const SCORE_WINDOW = 0.1
const ROUTING_USER_TURNS = 2
const ROUTING_CHARS_PER_TURN = 400

/** Build a compact semantic routing query from the current request and recent user goals.
 *  Current text comes first because MiniLM has a bounded input window. Assistant replies are
 *  excluded: their offers and narration must not create tool intent that the user did not express. */
export function contextualToolRoutingText(
  query: string,
  history: readonly { role: string; content: string }[]
): string {
  const priorGoals = history
    .filter((turn) => turn.role === 'user' && turn.content.trim())
    .slice(-ROUTING_USER_TURNS)
    .reverse()
    .map((turn) => `Prior user goal: ${turn.content.slice(0, ROUTING_CHARS_PER_TURN)}`)

  return [`Current user request: ${query.slice(0, ROUTING_CHARS_PER_TURN)}`, ...priorGoals].join(
    '\n'
  )
}

// Process-lifetime cache of tool embeddings, keyed by a hash of the tool text.
const toolVecCache = new Map<string, number[]>()

// djb2 — a cheap content hash for the cache key (not security-sensitive).
function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h) ^ s.charCodeAt(i)
  }
  return (h >>> 0).toString(36)
}

function toolText(tool: unknown): string {
  const t = tool as {
    name?: string
    description?: string
    function?: { name?: string; description?: string }
  }
  const name = t.function?.name ?? t.name ?? ''
  const desc = t.function?.description ?? t.description ?? ''
  return `${name}\n${desc}`.trim()
}

/** Dot product — equals cosine similarity for normalized vectors. */
function dot(a: number[], b: number[]): number {
  let s = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    s += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return s
}

async function embedTool(text: string, embed: EmbedDeps['embed']): Promise<number[]> {
  const key = hash(text)
  const hit = toolVecCache.get(key)
  if (hit) {
    return hit
  }
  const v = await embed(text)
  toolVecCache.set(key, v)
  return v
}

/** Embed every tool not yet cached in one call. A failure leaves them to embedTool, one by one. */
async function cacheToolVectors(tools: unknown[], deps: EmbedDeps): Promise<void> {
  if (!deps.embedMany) return
  const missing = [...new Set(tools.map(toolText))].filter((text) => !toolVecCache.has(hash(text)))
  if (!missing.length) return
  try {
    const vectors = await deps.embedMany(missing)
    missing.forEach((text, i) => {
      const vector = vectors[i]
      if (vector?.length) toolVecCache.set(hash(text), vector)
    })
  } catch {
    /* embedTool retries each tool on its own */
  }
}

/** Reorder tools so the built-ins (first `keepFirst`) stay put and the connector
 *  tools after them are sorted by DESCENDING cosine similarity to `query`. Returns
 *  the input unchanged when there's nothing to gain (≤1 connector tool, empty
 *  query). THROWS if the query itself can't be embedded — the caller catches that
 *  and falls back to lexical ranking. A single tool that fails to embed is ranked
 *  last rather than failing the whole turn. */
export async function rankConnectorToolsSemantic(
  query: string,
  tools: unknown[],
  keepFirst: number,
  deps: EmbedDeps
): Promise<unknown[]> {
  if (tools.length - keepFirst <= 1 || !query.trim()) {
    return tools
  }
  const qv = await deps.embed(query) // may throw → caller falls back to lexical
  const builtins = tools.slice(0, keepFirst)
  const connectors = tools.slice(keepFirst)
  await cacheToolVectors(connectors, deps)
  const scored = await Promise.all(
    connectors.map(async (tool, i) => {
      try {
        const tv = await embedTool(toolText(tool), deps.embed)
        return { tool, i, score: dot(qv, tv) }
      } catch {
        return { tool, i, score: -1 } // un-embeddable → rank last, don't fail all
      }
    })
  )
  scored.sort((a, b) => b.score - a.score || a.i - b.i)
  return [...builtins, ...scored.map((s) => s.tool)]
}

/** Select the small set of tools that is pertinent to this conversation context. Unlike the
 *  older rank-only path, this scores built-ins and connector tools together, so
 *  an unrelated schema is never sent merely because there is room for it. */
export async function selectRelevantToolsSemantic(
  query: string,
  tools: unknown[],
  deps: EmbedDeps,
  /** The user's current message on its own, for sentence-level matching (tool-intent). */
  request?: string
): Promise<unknown[]> {
  if (!query.trim() || tools.length === 0) return []

  const qv = await deps.embed(query)
  await cacheToolVectors(tools, deps)
  // Tools with example requests are judged against them and against chat answers (tool-intent);
  // the rest by their description.
  const toolName = (tool: unknown): string => {
    const t = tool as { name?: string; function?: { name?: string } }
    return t.function?.name ?? t.name ?? ''
  }
  const sentences = await Promise.all(requestSentences(request ?? '').map((s) => deps.embed(s)))
  const names = tools.map(toolName)
  if (deps.embedMany) await cacheToolExamples(names, deps.embedMany)
  const intents = await toolIntents(qv, deps.embed, names, sentences)
  const byExample = tools
    .filter((tool) => intents.has(toolName(tool)))
    .sort((a, b) => (intents.get(toolName(b)) ?? 0) - (intents.get(toolName(a)) ?? 0))
  const described = tools.filter((tool) => !toolIntentExamples(toolName(tool)))
  const scored = await Promise.all(
    described.map(async (tool, index) => {
      try {
        return { tool, index, score: dot(qv, await embedTool(toolText(tool), deps.embed)) }
      } catch {
        return { tool, index, score: -1 }
      }
    })
  )
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  const best = scored[0]?.score ?? -1
  const floor =
    (await chatCloseness(qv, deps.embed)) >= CHAT_ANSWER ? RELEVANCE_FLOOR_IN_CHAT : RELEVANCE_FLOOR
  const byDescription =
    best < floor
      ? []
      : scored
          .filter((candidate) => candidate.score >= floor && candidate.score >= best - SCORE_WINDOW)
          .map((candidate) => candidate.tool)

  return [...byExample, ...byDescription].slice(0, MAX_RELEVANT_TOOLS)
}

/** Test-only: clear the tool-embedding cache between cases. */
export function _clearToolVecCache(): void {
  toolVecCache.clear()
}
