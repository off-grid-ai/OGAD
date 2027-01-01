// Pure SSE streaming parse + reasoning/content split, extracted from llm.ts so the
// exact area behind a past streaming bug is unit-testable WITHOUT a socket. No
// http/fs/electron imports, no side effects beyond the caller-supplied callback.
//
// parseSseLine turns one raw `data:` frame line into a delta (or nothing). OGAI-E's ThinkingReader tells
// the thinking from the answer.

type DeltaKind = 'content' | 'reasoning'

export interface StreamEvent {
  text: string
  kind: DeltaKind
}

/** One streamed tool-call delta fragment. The first fragment for a given `index`
 *  carries `id` + `function.name`; subsequent fragments append `function.arguments`
 *  (the JSON args arrive as a concatenated string across fragments). */
export interface SseToolCallDelta {
  index: number
  id?: string
  function?: { name?: string; arguments?: string }
}

/** Shape of a single streamed delta from the OpenAI-style chat-completions SSE. */
export type SseReasoningDetail = Record<string, unknown>

interface SseDelta {
  reasoning_content?: string
  /** OpenRouter can stream plain reasoning under this OpenAI-compatible alias. */
  reasoning?: string
  /** Structured reasoning used by Gemini and other remote providers. */
  reasoning_details?: SseReasoningDetail[]
  content?: string
  tool_calls?: SseToolCallDelta[]
}

/** Return only displayable reasoning. Encrypted and signature payloads stay private. */
export function displayableReasoningDelta(delta: SseDelta): string {
  if (delta.reasoning_content) return delta.reasoning_content
  if (delta.reasoning) return delta.reasoning
  return (delta.reasoning_details ?? [])
    .map((detail) =>
      typeof detail.text === 'string'
        ? detail.text
        : typeof detail.summary === 'string'
          ? detail.summary
          : ''
    )
    .filter(Boolean)
    .join('')
}

/** One parsed OpenAI-compatible SSE choice. Finish metadata lives beside the
 * delta on the wire, so keep it beside (not inside) the streamed token shape. */
/** OpenAI's token accounting, sent on the final chunk when the server reports usage. */
export interface SseUsage {
  prompt_tokens?: number
  completion_tokens?: number
}

/**
 * llama.cpp's per-request measurements, sent alongside usage on the final chunk. Kept as its own
 * shape rather than folded into usage: these are the server's OWN measurements of its prefill and
 * decode rates, which we cannot compute from the outside, and only llama.cpp sends them.
 */
export interface SseTimings {
  prompt_n?: number
  prompt_ms?: number
  prompt_per_second?: number
  predicted_n?: number
  predicted_ms?: number
  predicted_per_second?: number
}

/** What an Off Grid gateway says a waiting request is waiting for (see model-server/early-stream). */
export interface SseWaitStatus {
  phase: 'queued' | 'loading'
  ahead?: number
  model?: string
}

export interface SseFrame {
  delta: SseDelta
  finishReason: string | null
  usage?: SseUsage
  timings?: SseTimings
  status?: SseWaitStatus
  /** An error the server reported inside the stream, after its headers had gone out. */
  error?: string
}

/** A fully-assembled tool call (after accumulating its streamed fragments). */
export interface AssembledToolCall {
  id: string
  name: string
  arguments: string // raw JSON string as sent by the model
}

/**
 * Accumulate streamed tool_call fragments (see SseToolCallDelta) into whole calls.
 * The model streams a tool call as: one fragment with {index, id, function.name} then
 * N fragments with {index, function.arguments:"<piece>"} that concatenate into the JSON
 * args. Keyed by `index` so parallel tool calls in one turn stay separate. Pure - feed
 * it each delta's tool_calls, then read `list()` when the round ends.
 */
export function createToolCallAccumulator(onReady?: (call: AssembledToolCall) => void): {
  push: (deltas: SseToolCallDelta[] | undefined) => void
  list: () => AssembledToolCall[]
  /** Report every call not yet reported as ready. Call once when the stream ends. */
  end: () => void
} {
  const byIndex = new Map<number, { id: string; name: string; args: string }>()
  const reported = new Set<number>()
  // Calls stream in index order, so a call is complete once a later index starts. Reporting it
  // then lets a caller act on it while the model is still writing the rest of the round.
  const report = (below: number): void => {
    if (!onReady) return
    for (const [index, call] of [...byIndex.entries()].sort((a, b) => a[0] - b[0])) {
      if (index >= below || reported.has(index) || !call.name) continue
      reported.add(index)
      onReady({ id: call.id, name: call.name, arguments: call.args })
    }
  }
  const push = (deltas: SseToolCallDelta[] | undefined): void => {
    if (!deltas) return
    for (const d of deltas) {
      if (!byIndex.has(d.index)) report(d.index)
      const cur = byIndex.get(d.index) ?? { id: '', name: '', args: '' }
      if (d.id) cur.id = d.id
      if (d.function?.name) cur.name = d.function.name
      if (d.function?.arguments) cur.args += d.function.arguments
      byIndex.set(d.index, cur)
    }
  }
  const list = (): AssembledToolCall[] =>
    [...byIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({ id: v.id, name: v.name, arguments: v.args }))
      .filter((c) => c.name) // drop any fragment that never got a name
  return { push, list, end: () => report(Number.POSITIVE_INFINITY) }
}

/**
 * Parse ONE line of the SSE body. Returns the first choice when the line is a
 * usable `data:` frame, or null for anything to skip (blank line, non-data line,
 * the `[DONE]` sentinel, or an unparsable/partial frame). Mirrors the original
 * inline handling exactly: trim, require the `data:` prefix, strip it, trim, skip
 * `[DONE]`, JSON-parse, reach into choices[0]. A finish-only frame is usable even
 * when its delta is omitted because the caller needs its cutoff metadata.
 */
export function parseSseLine(rawLine: string): SseFrame | null {
  const line = rawLine.trim()
  if (!line.startsWith('data:')) return null
  const data = line.slice(5).trim()
  if (data === '[DONE]') return null
  try {
    const parsed = JSON.parse(data)
    // Usage and timings arrive on a FINAL chunk that carries no choices at all, so they have to be
    // read before the choice check - that check used to drop this frame, which is why the app had
    // no idea how fast anything generated.
    const usage = (parsed?.usage ?? undefined) as SseUsage | undefined
    const timings = (parsed?.timings ?? undefined) as SseTimings | undefined
    if (parsed?.error) {
      const message = parsed.error?.message ?? parsed.error
      return { delta: {}, finishReason: null, error: String(message) }
    }
    // Read from the wire: only a phase this client knows is a wait status.
    const status = parsed?.offgrid_status as { phase?: unknown } | undefined
    if (status?.phase === 'queued' || status?.phase === 'loading') {
      return { delta: {}, finishReason: null, status: status as SseWaitStatus }
    }
    const choice = parsed?.choices?.[0]
    if (!choice || typeof choice !== 'object') {
      return usage || timings ? { delta: {}, finishReason: null, usage, timings } : null
    }
    const delta = choice.delta
    const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null
    if (delta && typeof delta === 'object') {
      return { delta: delta as SseDelta, finishReason, usage, timings }
    }
    if (finishReason) return { delta: {}, finishReason, usage, timings }
    return null
  } catch {
    // partial / ignorable line
    return null
  }
}
