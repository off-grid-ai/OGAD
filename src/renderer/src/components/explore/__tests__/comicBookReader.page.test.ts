import { JSDOM, VirtualConsole } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { withHtmlErrorOverlay } from '@renderer/lib/artifact-error-overlay'
import { buildComicBookReader } from '../comicBookReader'

function load(html: string): { dom: JSDOM; errors: string[] } {
  const errors: string[] = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (error) => errors.push(error.message))
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole
  })
  return { dom, errors }
}

const nextFrame = (dom: JSDOM): Promise<void> =>
  new Promise((resolve) => dom.window.requestAnimationFrame(() => resolve()))

describe('comic book reader page', () => {
  it('resizes without an error while no page has been drawn yet', async () => {
    const { dom, errors } = load(withHtmlErrorOverlay(buildComicBookReader([], 10, 'Lighthouse')))

    dom.window.dispatchEvent(new dom.window.Event('resize'))
    await nextFrame(dom)

    expect(errors).toEqual([])
    expect(dom.window.document.querySelector('[data-og-artifact-error]')).toBeNull()
  })
})

describe('artifact error overlay', () => {
  it('shows a page error and closes when the person dismisses it', () => {
    const { dom } = load(withHtmlErrorOverlay('<html><head></head><body></body></html>'))
    const { document } = dom.window

    dom.window.dispatchEvent(
      new dom.window.ErrorEvent('error', { message: 'fitCopy failed', error: null })
    )
    const overlay = document.querySelector('[data-og-artifact-error]')
    expect(overlay?.textContent).toContain('fitCopy failed')

    document
      .querySelector<HTMLButtonElement>('[data-og-artifact-error] [aria-label="Close"]')!
      .click()
    expect(document.querySelector('[data-og-artifact-error]')).toBeNull()

    dom.window.dispatchEvent(
      new dom.window.ErrorEvent('error', { message: 'another failure', error: null })
    )
    expect(document.querySelector('[data-og-artifact-error]')?.textContent).toContain(
      'another failure'
    )
  })
})
