/** What the model is thinking in one step: all of the current attempt so far, or a finished remark. */
export interface StepReasoning {
  step: number
  content: string
  live: boolean
}

interface StepText {
  finished: string[]
  /** The attempt being written. Each live event carries all of it, so it is replaced, never added to. */
  current: string | null
}

/**
 * One transcript for a whole task, so a new step or another try never replaces what the person has read.
 *
 * An empty live event starts an attempt and a live: false event ends it. The text itself can't tell them
 * apart: another try starts afresh, and a long attempt is sent as its last part only, so neither begins
 * with the text before it.
 */
export function createReasoningTranscript(): (reasoning: StepReasoning) => string {
  const steps = new Map<number, StepText>()

  return ({ step, content: raw, live }) => {
    const content = raw.trim()
    const text = steps.get(step) ?? { finished: [], current: null }
    const finish = (part: string | null): void => {
      if (part && !text.finished.some((earlier) => earlier.includes(part))) text.finished.push(part)
    }
    if (live && content) text.current = content
    else {
      if (live) finish(text.current)
      else finish(content || text.current)
      text.current = null
    }
    if (text.current || text.finished.length) steps.set(step, text)
    return [...steps]
      .map(([number, { finished, current }]) =>
        [`### Step ${number}`, ...finished, ...(current ? [current] : [])].join('\n\n')
      )
      .join('\n\n')
  }
}
