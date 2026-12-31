// "Get faster answers": what the chat card shows, and whether the switch paid off on this computer. Pure, for both
// processes. The model and chip it is offered on are OGAI-E's to say; this only follows one offer through.

/** An answer long enough to time, in tokens. */
const TIMED_TOKENS = 40
/** The person has felt the wait once an answer took this long. */
const FELT_SECONDS = 3
/** Clearly faster on the first answer, so there is no need to wait for more. */
const CLEAR = 1.1
/** The least that counts as faster once there are several answers. */
const WORTH_IT = 1.05
const MOST_TRIES = 3

/** One finished answer, as the chat measured it. */
export interface TimedAnswer {
  tokensPerSecond: number
  tokens: number
  seconds: number
}

export type FasterAnswersStatus =
  /** Nothing to show: not this model or computer, already on, or said no. */
  | { phase: 'none' }
  /** `downloadBytes` is 0 when the file is here already. */
  | { phase: 'offer'; downloadBytes: number }
  /** They said yes. `active` is false when the download stopped before the end. */
  | { phase: 'getting'; downloadBytes: number; active: boolean }
  /** The file is here; it switches on between answers. */
  | { phase: 'ready' }
  /** On, and waiting for an answer to time. */
  | { phase: 'trying' }
  | { phase: 'faster'; percent: number }
  /** It was not faster here, so it is off again. */
  | { phase: 'not_faster'; spaceBytes: number }

export const canTime = (answer: TimedAnswer): boolean =>
  answer.tokens >= TIMED_TOKENS && answer.tokensPerSecond > 0

/** An answer the person had to wait for. */
export const feltTheWait = (answer: TimedAnswer): boolean =>
  canTime(answer) && answer.seconds >= FELT_SECONDS

/** The verdict so far, or null while it needs another answer. */
export function judge(
  before: number,
  after: readonly number[]
): { faster: boolean; percent: number } | null {
  const sorted = [...after].sort((a, b) => a - b)
  const middle = sorted[Math.floor((sorted.length - 1) / 2)]
  if (middle === undefined) return null
  const gain = middle / before
  if (gain < CLEAR && after.length < MOST_TRIES) return null
  return { faster: gain >= WORTH_IT, percent: Math.round((gain - 1) * 100) }
}
