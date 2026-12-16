// @vitest-environment jsdom
/**
 * Cmd + mouse wheel steps the saved zoom on macOS. The preload bridge is the only fake.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const step = vi.fn(async () => 0)

function wheel(deltaY: number, keys: { metaKey?: boolean; ctrlKey?: boolean } = {}): WheelEvent {
  const event = new WheelEvent('wheel', { deltaY, cancelable: true, ...keys })
  window.dispatchEvent(event)
  return event
}

beforeAll(async () => {
  Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })
  ;(window as unknown as { api: unknown }).api = { zoom: { step } }
  const { initWheelZoom } = await import('../wheel-zoom')
  initWheelZoom()
})
afterAll(() => {
  Object.defineProperty(navigator, 'platform', { value: '', configurable: true })
})
beforeEach(() => step.mockClear())

describe('Cmd + wheel zoom on macOS', () => {
  it('one notch up zooms in, one notch down zooms out', () => {
    const up = wheel(-100, { metaKey: true })
    expect(up.defaultPrevented).toBe(true)
    expect(step).toHaveBeenLastCalledWith(1)
    wheel(100, { metaKey: true })
    expect(step).toHaveBeenLastCalledWith(-1)
  })

  it('a trackpad swipe steps once it has travelled a notch, not on every event', () => {
    for (let i = 0; i < 4; i++) wheel(-20, { metaKey: true })
    expect(step).not.toHaveBeenCalled()
    wheel(-20, { metaKey: true })
    expect(step).toHaveBeenCalledTimes(1)
  })

  it('a plain scroll and a pinch (Ctrl + wheel) leave the zoom alone', () => {
    const scroll = wheel(-300)
    const pinch = wheel(-300, { ctrlKey: true, metaKey: true })
    expect(step).not.toHaveBeenCalled()
    expect(scroll.defaultPrevented).toBe(false)
    expect(pinch.defaultPrevented).toBe(false)
  })
})
