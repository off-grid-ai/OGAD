/**
 * Checks the harness makes before an action that cannot be taken back (25 Nov, offsite_flight: the
 * agent booked London to Lisbon for "London to Amsterdam" and pressed "Add one checked bag" seven
 * times). The models act; these two rules only stop an action the page shows is wrong.
 */

/** A button that does one thing once: a second press does it again (another bag, another order). */
const ONE_SHOT = /^(add|book|buy|pay|purchase|order|place|send|submit|confirm|reserve|complete)\b/i

/** The clickable name of a snapshot line: `- button "Add one checked bag ($35.00)" [ref=e103]`. */
export function clickName(line: string | undefined): string | null {
  const m = line ? /^\s*-\s*(?:button|link|menuitem|option|radio|checkbox|tab)\s+"([^"]+)"/.exec(line) : null
  return m ? m[1]!.replace(/\s+/g, ' ').trim() : null
}

export function isOneShot(name: string | null): name is string {
  return Boolean(name && ONE_SHOT.test(name))
}

/** The page's place in the site, for "the same page": its address without the query. */
export function pagePlace(url: string): string {
  try {
    const u = new URL(url)
    return `${u.host}${u.pathname}`
  } catch {
    return url
  }
}

const CHOICE = /\[(checked|selected)\]|^\s*-\s*(textbox|combobox|spinbutton)\b.*\]: /
const INDENT = (line: string): number => /^\s*/.exec(line)![0].length

/**
 * The choices beside a button now: checked boxes and radios, picked options, typed values in the
 * part of the page it belongs to (up to the nearest heading). A one-shot button pressed again
 * after its own choices changed is a new press ("Confirm seat" for another seat, 25 Nov); one with
 * no choices of its own stays a repeat ("Add one checked bag" six times, while a seat changed).
 */
export function buttonChoices(snapshot: string, ref: string): string {
  const lines = snapshot.split('\n')
  const at = lines.findIndex((line) => line.includes(`[ref=${ref}]`))
  if (at < 0) return ''
  let from = at
  let to = at
  // Climb to the enclosing part that has a heading, three levels at most.
  for (let level = 0; level < 3; level += 1) {
    const indent = INDENT(lines[from]!)
    let parent = from - 1
    while (parent >= 0 && INDENT(lines[parent]!) >= indent) parent -= 1
    if (parent < 0) break
    from = parent
    to = from
    while (to + 1 < lines.length && INDENT(lines[to + 1]!) > INDENT(lines[from]!)) to += 1
    if (lines.slice(from, to + 1).some((line) => /^\s*-\s*heading\b/.test(line))) break
  }
  return lines
    .slice(from, to + 1)
    .filter((line) => CHOICE.test(line))
    .map((line) => line.replace(/\[ref=[^\]]*\]/g, '').trim())
    .join('\n')
}

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
/** Capitalised words that are not facts to check. */
const NOT_FACTS = new Set(['i', 'the', 'a', 'an', 'please', 'open', 'book', 'send', 'select', 'search', 'set', 'add', 'pick', 'choose', 'click', 'go', 'find', 'enter', 'fill', 'confirm', 'check', 'reply', 'buy', 'pay', 'order', 'submit', 'use', 'make', 'get', 'filter', 'sort'])

/**
 * The facts a step names that the page must show before it commits: place and other proper names
 * and numbers (dates, times, amounts). Days and months match by their first three letters
 * (Friday ~ Fri, December ~ Dec).
 */
export function stepFacts(step: string): string[] {
  const facts = new Set<string>()
  const words = step.split(/\s+/).map((w) => w.replace(/^[^\w]+|[^\w:.]+$/g, ''))
  for (const [i, word] of words.entries()) {
    if (!word) continue
    // "before 13:00", "under $200": a limit, not a value the page repeats.
    if (/^(before|after|by|under|over|below|above|within|less|more)$/i.test(words[i - 1] ?? '')) continue
    if (/^\d/.test(word)) facts.add(word.replace(/[.:]$/, ''))
    else if (/^[A-Z][a-z]+$/.test(word) && !NOT_FACTS.has(word.toLowerCase())) facts.add(word)
  }
  return [...facts]
}

/**
 * The values the task fixes with a preposition: "from London", "to Amsterdam", "on Friday 11
 * December". A page about the thing being committed (it shows one of them) must show them all
 * (25 Nov: "Confirm and pay" for Lisbon to Lisbon while the step was "Add one checked bag", which
 * names no place).
 */
export function anchoredFacts(goal: string): string[] {
  const facts = new Set<string>()
  const tokens = goal.split(/\s+/)
  for (let i = 0; i < tokens.length; i += 1) {
    if (!/^(from|to|on|at|in)$/i.test(tokens[i]!)) continue
    // "London to Amsterdam": the place before "to" is fixed too.
    const before = (tokens[i - 1] ?? '').replace(/^[^\w]+|[^\w]+$/g, '')
    if (/^to$/i.test(tokens[i]!) && /^[A-Z][a-z]+$/.test(before) && !NOT_FACTS.has(before.toLowerCase())) facts.add(before)
    for (let j = i + 1; j < tokens.length; j += 1) {
      const raw = tokens[j]!
      const word = raw.replace(/^[^\w]+|[^\w]+$/g, '')
      if (!word || /[@/]/.test(raw)) break
      const isValue = /^\d+$/.test(word) || (/^[A-Z][a-z]+$/.test(word) && !NOT_FACTS.has(word.toLowerCase()))
      if (!isValue) break
      facts.add(word)
      if (/[,.;:?!)]$/.test(raw)) break
    }
  }
  return [...facts]
}

/** The step's facts the page does not show. */
export function missingFacts(step: string, page: string): string[] {
  return missingOf(stepFacts(step), page)
}

/** The task's anchored values a page about them leaves out: none when it shows none of them. */
export function missingAnchored(goal: string, page: string): string[] {
  const facts = anchoredFacts(goal)
  const missing = missingOf(facts, page)
  return missing.length < facts.length ? missing : []
}

function missingOf(facts: string[], page: string): string[] {
  const text = page.toLowerCase()
  return facts.filter((fact) => {
    const f = fact.toLowerCase()
    if (DAYS.includes(f) || MONTHS.includes(f)) return !text.includes(f.slice(0, 3))
    return !text.includes(f)
  })
}
