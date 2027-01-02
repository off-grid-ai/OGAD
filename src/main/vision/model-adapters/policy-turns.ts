import type {
  VisionPolicyHistoryStep,
  VisionPolicyMessage,
  VisionPolicyResponse,
  VisionPolicyToolCall
} from './types'

const TRAJECTORY_STEP_LIMIT = 12
const TRAJECTORY_CHAR_LIMIT = 24_000

/** A chat template reads the arguments as JSON, so a call whose arguments can't be read goes back without them. */
function replayableArguments(call: VisionPolicyToolCall): string {
  try {
    const value: unknown = JSON.parse(call.arguments)
    return value && typeof value === 'object' && !Array.isArray(value) ? call.arguments : '{}'
  } catch {
    return '{}'
  }
}

/**
 * One earlier turn, the way the model itself made it: its words, its tool calls as tool calls, and
 * the answer to each call as a tool result. Written out as text instead, a small model copies the
 * text and stops calling tools.
 */
export function replayedTurn(
  turn: VisionPolicyResponse,
  result: string,
  options: { id: string; reasoning?: string }
): VisionPolicyMessage[] {
  const content = `${options.reasoning ? `<think>${options.reasoning}</think>\n` : ''}${turn.content}`
  if (turn.toolCalls.length === 0) {
    return [
      { role: 'assistant', content },
      { role: 'user', content: result }
    ]
  }
  const calls = turn.toolCalls.map((call, index) => ({
    id: call.id || `${options.id}-${index + 1}`,
    type: 'function' as const,
    function: { name: call.name, arguments: replayableArguments(call) }
  }))
  return [
    { role: 'assistant', content, tool_calls: calls },
    ...calls.map((call) => ({ role: 'tool' as const, tool_call_id: call.id, content: result }))
  ]
}

function stepTurn(step: VisionPolicyHistoryStep): VisionPolicyResponse {
  return step.turn ?? { content: step.response, toolCalls: [] }
}

function stepChars(step: VisionPolicyHistoryStep): number {
  const turn = stepTurn(step)
  return (
    turn.content.length +
    turn.toolCalls.reduce((sum, call) => sum + call.name.length + call.arguments.length, 0) +
    step.actionText.length +
    (step.reasoning?.length ?? 0) +
    (step.result?.length ?? 0)
  )
}

function boundedTrajectory(history: readonly VisionPolicyHistoryStep[]): VisionPolicyHistoryStep[] {
  const retained: VisionPolicyHistoryStep[] = []
  let chars = 0
  for (const step of history.slice(-TRAJECTORY_STEP_LIMIT).reverse()) {
    const size = stepChars(step)
    if (retained.length > 0 && chars + size > TRAJECTORY_CHAR_LIMIT) break
    retained.push(step)
    chars += size
  }
  return retained.reverse()
}

/** The steps so far, oldest first, for every model that decides through tools. */
export function trajectoryMessages(
  history: readonly VisionPolicyHistoryStep[]
): VisionPolicyMessage[] {
  return boundedTrajectory(history).flatMap((step, index) => {
    const observation: VisionPolicyMessage = {
      role: 'user',
      content: step.screenshotDataUrl
        ? [
            { type: 'text', text: `Ordered trajectory step ${index + 1} observation.` },
            { type: 'image_url', image_url: { url: step.screenshotDataUrl } }
          ]
        : `Ordered trajectory step ${index + 1} observation. The image is outside the bounded visual window.`
    }
    const result = `Tool result: ${step.result ?? `action crossed the execution boundary: ${step.actionText}`}`
    return [
      observation,
      ...replayedTurn(stepTurn(step), result, {
        id: `step-${index + 1}`,
        reasoning: step.reasoning
      })
    ]
  })
}
