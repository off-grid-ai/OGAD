// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { UiSettingsSection } from '../UiSettingsSection'

// The computer's reduced-motion setting is the device boundary: a fake that can change while open.
let reduce = false
const listeners = new Set<(event: MediaQueryListEvent) => void>()
function setComputerReducesMotion(on: boolean): void {
  reduce = on
  act(() => {
    for (const listener of listeners) listener({ matches: on } as MediaQueryListEvent)
  })
}

beforeEach(() => {
  window.localStorage.clear()
  reduce = false
  listeners.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    get matches() {
      return reduce
    },
    media: query,
    addEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) =>
      listeners.add(listener),
    removeEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) =>
      listeners.delete(listener)
  }))
  ;(window as unknown as { api: unknown }).api = {
    setMotionPreference: vi.fn(),
    // The main process's saved zoom level, which the Size row reads.
    zoom: { get: async () => 0, onChange: () => () => {} }
  }
})

afterEach(cleanup)

const animations = (): HTMLElement => screen.getByRole('switch', { name: /^Animations/ })

describe('Settings > UI > Animations', () => {
  it('follows the computer live until the person picks', () => {
    render(<UiSettingsSection />)
    expect(animations().getAttribute('aria-checked')).toBe('true')

    setComputerReducesMotion(true)
    expect(animations().getAttribute('aria-checked')).toBe('false')

    setComputerReducesMotion(false)
    expect(animations().getAttribute('aria-checked')).toBe('true')
  })

  it('keeps the person’s choice when the computer changes', async () => {
    render(<UiSettingsSection />)
    await userEvent.click(animations())
    expect(animations().getAttribute('aria-checked')).toBe('false')

    setComputerReducesMotion(false)
    expect(animations().getAttribute('aria-checked')).toBe('false')
  })
})
