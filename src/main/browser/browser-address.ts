import { parse } from 'tldts'

/**
 * Convert what the user enters in the address field to a safe web URL. A host gets HTTPS; a local
 * address (localhost, an IP, a host with a port) gets HTTP, the way a dev server serves it; other
 * text becomes a search. The browser rail never accepts file:, javascript:, or app protocols here.
 */
const LOCAL_ADDRESS =
  /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\]|[a-z0-9-]+(\.[a-z0-9-]+)*:\d{1,5})(:\d{1,5})?([/?#]\S*)?$/i

export function normalizeBrowserAddress(input: string): string | null {
  const value = input.trim()
  if (!value) {
    return null
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
    } catch {
      return null
    }
  }
  if (LOCAL_ADDRESS.test(value)) {
    try {
      return new URL(`http://${value}`).toString()
    } catch {
      return null
    }
  }
  if (!/\s/.test(value) && value.includes('.')) {
    try {
      return new URL(`https://${value}`).toString()
    } catch {
      return null
    }
  }
  return `https://www.google.com/search?q=${encodeURIComponent(value)}`
}

/** What may be an address: everything after http(s)://, or names joined by dots and what follows. */
const WRITTEN_ADDRESS =
  /https?:\/\/[^\s<>"]+|(?<![\p{Script=Latin}\p{N}@._-])[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?(?:[/?#][^\s<>"]*)?/giu

/**
 * The first web address the person wrote in a task, whole. It saves a model round trip for a task
 * like "open example.com". A name without http(s):// counts only when its ending is a real one on the
 * web, so "report.pdf" is not taken for a site.
 */
export function explicitBrowserAddress(goal: string): string | null {
  for (const [written] of goal.matchAll(WRITTEN_ADDRESS)) {
    // The sentence's own marks come after the address; a bracket may belong to it: /Cat_(animal).
    const address = written.replace(written.includes('(') ? /[.,;:!?'’]+$/ : /[.,;:!?'’)\]}]+$/, '')
    if (/^https?:/i.test(address) || parse(address).isIcann) return normalizeBrowserAddress(address)
  }
  return null
}
