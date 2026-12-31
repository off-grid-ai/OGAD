const BLOCK = 'p,li,h1,h2,h3,h4,h5,h6,td,th,pre,blockquote,figcaption,div'
/** Text a person cannot read as part of the conversation: controls and screen-reader-only labels. */
const SKIP = 'button,.sr-only,[aria-hidden="true"],style,script,textarea'
/** Keeps a match from running from one paragraph or table cell into the next. */
const BLOCK_BREAK = '\u0000'

function matcher(query: string): RegExp | null {
  const words = query.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return null
  return new RegExp(
    words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'),
    'giu'
  )
}

/** Every place `query` reads in `root`, in reading order. Letter case and line breaks do not matter,
 *  and a match may run through bold, links or code inside one paragraph. */
export function findInText(root: HTMLElement, query: string): Range[] {
  const pattern = matcher(query)
  if (!pattern) return []
  const parts: { node: Text; start: number }[] = []
  let text = ''
  let block: Element | null = null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    const parent = node.parentElement
    if (!parent || parent.closest(SKIP)) continue
    const nextBlock = parent.closest(BLOCK)
    if (nextBlock !== block) text += BLOCK_BREAK
    block = nextBlock
    parts.push({ node, start: text.length })
    text += node.data
  }
  const ranges: Range[] = []
  let part = 0
  const partAt = (offset: number): { node: Text; start: number } => {
    while (part + 1 < parts.length && parts[part + 1]!.start <= offset) part += 1
    return parts[part]!
  }
  for (const match of text.matchAll(pattern)) {
    const first = partAt(match.index)
    const last = match.index + match[0].length - 1
    const range = document.createRange()
    range.setStart(first.node, match.index - first.start)
    const end = partAt(last)
    range.setEnd(end.node, last - end.start + 1)
    ranges.push(range)
  }
  return ranges
}
