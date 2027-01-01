// Reads a streamed reply: the answer, the thinking, the tool calls and how it performed.
import {
  cutOffCalls,
  readToolRequests,
  sentCalls,
  ThinkingReader,
  StrayMarks,
  ToolRequestReader,
  wasCutOff,
  type Offered,
  type ReplyPart
} from 'ogai-e'
import {
  parseSseLine,
  displayableReasoningDelta,
  createToolCallAccumulator,
  type AssembledToolCall,
  type SseReasoningDetail,
  type SseTimings,
  type SseUsage,
  type SseWaitStatus
} from './sse-stream'
import { generationMetrics, type GenerationMetrics } from '../../shared/generation-metrics'

/** Injectable clock so the accumulator's timing is testable without waiting in real time. */
const now = (): number => Date.now()

export interface StreamResult {
  content: string
  toolCalls: AssembledToolCall[]
  /** Provider reasoning blocks must be replayed unchanged with assistant tool calls.
   * Gemini uses their signed form to validate the next tool round. */
  reasoningDetails?: SseReasoningDetail[]
  /** Raw OpenAI-compatible stop reason. Product layers normalize this value. */
  finishReason: string | null
  /**
   * What the generation cost. Present when the stream was measured; absent where a StreamResult is
   * constructed directly (a vision adapter assembling one from a non-streamed reply), because an
   * unmeasured run has no metrics rather than zero ones.
   */
  metrics?: GenerationMetrics
}

export interface StreamOptions {
  /** The caller reads the calls in the reply itself (a screen model's own format), so its words come back untouched. */
  rawReply?: boolean
  signal?: AbortSignal
  timeoutMs?: number
  onToolCallStart?: (name?: string) => void
  /** One complete tool call, reported while the rest of the round is still streaming. */
  onToolCallReady?: (call: AssembledToolCall) => void
}

export interface CompletionStreamAccumulator {
  push(chunk: string): void
  finish(): StreamResult
  /** The prompt opened the <think> block, so the reply starts inside it (see OGAI-E's ThinkingReader). */
  startInsideThinking(): void
}

/** Transport-neutral OpenAI SSE projection. Local HTTP and selected remote
 * models feed the same parser, reasoning split, markup filter, and tool-call
 * accumulator so model location cannot change the caller-visible contract. */
export function createCompletionStreamAccumulator(
  onDelta: (text: string, kind: 'content' | 'reasoning') => void,
  onToolCallStart?: (name?: string) => void,
  onToolCallReady?: (call: AssembledToolCall) => void,
  /** A gateway's word on what a waiting request waits for, before its first token. */
  onWaitStatus?: (status: SseWaitStatus) => void,
  /** The tools whose calls are made when the model wrote them as text. OGAI-E does this itself for the models it runs,
   *  so those get none (`[]`): a tag made up in a chat without tools is hidden. Left out, the words stay untouched. */
  offered?: Offered
): CompletionStreamAccumulator {
  let buffer = ''
  let finishReason: string | null = null
  // Timed from the moment the accumulator is created - which is the moment the request goes out -
  // so time to first token includes queueing and prefill, the part the user actually waits through.
  const startedAtMs = now()
  let firstTokenAtMs: number | undefined
  let usage: SseUsage | undefined
  let timings: SseTimings | undefined
  const marks = { content: new StrayMarks(), reasoning: new StrayMarks() }
  const say = (text: string, kind: 'content' | 'reasoning'): void => {
    if (text) onDelta(text, kind)
  }
  const answer = new ToolRequestReader(offered)
  const thinking = new ToolRequestReader(offered && [])
  const splitter = new ThinkingReader()
  const think = (text: string): void => say(marks.reasoning.add(thinking.add(text)), 'reasoning')
  /** Thinking is over when the answer starts: what it held was words. */
  const endThinking = (): void =>
    say(marks.reasoning.add(thinking.end().text) + marks.reasoning.end(), 'reasoning')
  const show = (parts: ReplyPart[]): void => {
    for (const part of parts) {
      if (part.thinking) think(part.text)
      else {
        endThinking()
        say(marks.content.add(answer.add(part.text)), 'content')
      }
    }
  }
  const tools = createToolCallAccumulator(onToolCallReady)
  let toolCallStarted = false
  const reasoningDetails: SseReasoningDetail[] = []

  const push = (chunk: string): void => {
    buffer += chunk
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const frame = parseSseLine(line)
      if (!frame) continue
      if (frame.error) throw new Error(frame.error)
      if (frame.status) {
        onWaitStatus?.(frame.status)
        continue
      }
      if (frame.finishReason) finishReason = frame.finishReason
      if (frame.usage) usage = frame.usage
      if (frame.timings) timings = frame.timings
      if (frame.delta.reasoning_details?.length) {
        reasoningDetails.push(...frame.delta.reasoning_details)
      }
      const reasoning = displayableReasoningDelta(frame.delta)
      // Reasoning counts: it is the first thing the model produces and the first thing the user
      // sees move, so a thinking model's TTFT would otherwise read as the whole thinking pass.
      if ((reasoning || frame.delta.content) && firstTokenAtMs === undefined) firstTokenAtMs = now()
      if (reasoning) {
        // The server separates reasoning itself, so content is the answer.
        splitter.leave()
        think(reasoning)
      }
      if (frame.delta.content) show(splitter.add(frame.delta.content))
      if (frame.delta.tool_calls) {
        if (!toolCallStarted) {
          toolCallStarted = true
          onToolCallStart?.(
            frame.delta.tool_calls.find((call) => call.function?.name)?.function?.name
          )
        }
        tools.push(frame.delta.tool_calls)
      }
    }
  }

  return {
    push,
    startInsideThinking: () => splitter.startInside(),
    finish() {
      // A conforming SSE stream ends frames with a newline. Parse a final line
      // defensively because remote OpenAI-compatible providers can omit it.
      if (buffer) {
        push('\n')
      }
      show(splitter.end())
      endThinking()
      // A call the model never finished is never finished for it.
      const cut = wasCutOff(finishReason)
      say(marks.content.add(answer.end(cut).text) + marks.content.end(), 'content')
      tools.end()
      const read = readToolRequests(splitter.answer, offered, cut)
      const own = cutOffCalls(tools.list(), cut)
      return {
        content: read.text,
        toolCalls: own.length
          ? own
          : sentCalls(read.calls).map((call) => ({ id: call.id, ...call.function })),
        ...(reasoningDetails.length ? { reasoningDetails } : {}),
        finishReason,
        metrics: generationMetrics({
          startedAtMs,
          ...(firstTokenAtMs === undefined ? {} : { firstTokenAtMs }),
          finishedAtMs: now(),
          ...(usage ? { usage } : {}),
          ...(timings ? { timings } : {})
        })
      }
    }
  }
}
