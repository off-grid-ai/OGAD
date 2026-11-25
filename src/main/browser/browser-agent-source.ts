/**
 * Two kinds of task (Mac, 25 Nov). One says what to do ("book a nonstop London to Amsterdam flight
 * on 11 December"): the planner plans it whole. The other points somewhere else for that ("do what
 * Sam asked in his email"): a plan made before reading is a guess. That one runs in two phases: open
 * and read the source, then run the task again with what it says, as a task of the first kind.
 *
 * What the source says is someone else's words, so it is quoted in the task as data under the
 * user's own goal, and the user approves the rewritten task before it runs (prompt injection).
 */

export interface TaskSource {
  /** "Sam's email" */
  readonly name: string
  /** The goal of the reading phase: "Open Sam's email about my Amsterdam offsite flight". */
  readonly findGoal: string
}

const KINDS = 'e-?mail|message|note|text|chat|doc(?:ument)?|ticket|issue'

/** The source a task points to for its details, or null when the task says what to do itself. */
export function taskSource(goal: string): TaskSource | null {
  const asked = new RegExp(
    `\\bwhat (\\w+) (?:asked|said|wrote|wants|needs|requested)\\b.*?\\b(?:in|from|by) (?:his|her|their|the|my|this) (${KINDS})\\b`,
    'i'
  ).exec(goal)
  if (!asked) return null
  const name = `${asked[1]}'s ${asked[2]!.toLowerCase()}`
  const about = /\babout ((?:my |the |our )?[^,.;]+?)(?:,| including| and then| then|\.|$)/i.exec(goal)?.[1]
  return { name, findGoal: `Open ${name}${about ? ` about ${about}` : ''}` }
}

const TEXT_LINE = /^(\s*)- text: "?(.*?)"?$/
const LINK_LINE = /^(\s*)- link "([^"]*)"/
const INDENT = /^(\s*)/

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? [])
}

/**
 * The source's own words from the page it is open on: the text line sharing the most words with
 * the goal, with the text and link names beside it (a message body is text and links in turn).
 */
export function sourceText(snapshot: string, goal: string): string {
  const lines = snapshot.split('\n')
  const want = words(goal)
  let best = -1
  let bestScore = 0
  lines.forEach((line, i) => {
    const text = TEXT_LINE.exec(line)?.[2] ?? ''
    const shared = [...words(text)].filter((w) => want.has(w)).length
    if (text.length < 40 || shared < 2) return
    // More shared words first; then the longer line (the body, not its heading).
    const score = shared * 10_000 + text.length
    if (score > bestScore) {
      best = i
      bestScore = score
    }
  })
  if (best < 0) return ''
  const indent = INDENT.exec(lines[best]!)![1]!.length
  let from = best
  while (from > 0 && INDENT.exec(lines[from - 1]!)![1]!.length >= indent) from -= 1
  let to = best
  while (to + 1 < lines.length && INDENT.exec(lines[to + 1]!)![1]!.length >= indent) to += 1
  const parts: string[] = []
  for (const line of lines.slice(from, to + 1)) {
    if (INDENT.exec(line)![1]!.length !== indent) continue
    const text = TEXT_LINE.exec(line)?.[2] ?? LINK_LINE.exec(line)?.[2]
    if (text) parts.push(text.trim())
  }
  // The whole message: its last line is often the ask ("send the reference to travel@"); an 800-char
  // cut would drop it on a longer email (25 Nov audit).
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 4000)
}

/**
 * The task of the second phase: what the source asks, as the task itself. The reading is done, so
 * the "in his email" framing goes (25 Nov: with it, the planner went back to the mail app to
 * "book the flight"). Greeting and sign-off go too; the rest of the user's goal stays after it.
 */
export function taskWithSource(goal: string, source: TaskSource, text: string): string {
  const body = text
    .replace(/^(hi|hello|hey|dear)\b[^,.!]*[,.!]\s*/i, '')
    .replace(/\s+(thanks|thank you|cheers|best|regards)?[,.!]?\s*\w+\.?$/i, (end) =>
      /\b(thanks|thank you|cheers|best|regards)\b/i.test(end) || end.trim().split(/\s+/).length === 1 ? '' : end
    )
    .trim()
  const also = /\b(including|and also|then|and then)\b(.+)$/i.exec(goal)?.[0]?.replace(/[.!]+$/, '')
  return `${body}${also ? ` (${source.name[0]!.toUpperCase()}${source.name.slice(1)}; ${also})` : ''}`
}
