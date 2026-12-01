// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { withHtmlErrorOverlay } from '../artifact-error-overlay'

/** Runs the page's overlay script in this document, as the generated page would. */
function installOverlay(): void {
  const script = /<script>([\s\S]*)<\/script>/.exec(withHtmlErrorOverlay(''))?.[1] ?? ''
  new Function(script)()
}

const overlay = (): HTMLElement | null => document.querySelector('[data-og-artifact-error]')
const fail = (message: string): void => {
  window.dispatchEvent(new ErrorEvent('error', { message }))
}

describe('artifact error overlay', () => {
  it('shows an error again after the person closes it', () => {
    installOverlay()
    fail('boom')
    fail('boom')
    expect(overlay()?.querySelector('pre')?.textContent).toBe('boom')

    overlay()?.querySelector('button')?.click()
    expect(overlay()).toBeNull()

    fail('boom')
    expect(overlay()?.querySelector('pre')?.textContent).toBe('boom')
  })
})
