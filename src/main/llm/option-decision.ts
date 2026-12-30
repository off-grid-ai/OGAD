// A model's pick among a few options, in the words the screen's decisions use.
import type { ReplyByType } from '@ogai/sdk'

export interface OptionDecision {
  choice: number
  confidence: number
  /** How likely each option is, in the order they were asked. */
  probabilities: number[]
}

export function optionDecision(
  { items }: ReplyByType['label'],
  options: readonly string[]
): OptionDecision {
  const [pick] = items
  if (pick?.index === undefined) throw new Error('The Decision model picked none of the options.')
  const probabilities = options.map(() => 0)
  for (const { index, score } of items) if (index !== undefined) probabilities[index] = score ?? 0
  return { choice: pick.index, confidence: probabilities[pick.index] ?? 0, probabilities }
}
