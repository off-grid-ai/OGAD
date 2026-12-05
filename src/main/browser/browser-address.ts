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
