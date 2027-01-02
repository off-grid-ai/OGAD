// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import {
  afterScroll,
  distanceFromBottom,
  scrollsUp,
  shouldFollowBottom,
  FOLLOW_THRESHOLD_PX
} from '../scroll-follow'

describe('scroll-follow', () => {
  it('measures distance from the bottom', () => {
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 800, clientHeight: 200 })).toBe(0)
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 300, clientHeight: 200 })).toBe(500)
  })

  it('follows when pinned to the bottom', () => {
    expect(shouldFollowBottom({ scrollHeight: 1000, scrollTop: 800, clientHeight: 200 })).toBe(true)
  })

  it('keeps following within the slack threshold (nearly bottom)', () => {
    // 100px from the bottom (< 120) still tracks.
    expect(shouldFollowBottom({ scrollHeight: 1000, scrollTop: 700, clientHeight: 200 })).toBe(true)
  })

  it('follows at EXACTLY the threshold (<= boundary)', () => {
    // Distance == FOLLOW_THRESHOLD_PX: production uses <=, so equality must still follow.
    const m = { scrollHeight: 1000, scrollTop: 800 - FOLLOW_THRESHOLD_PX, clientHeight: 200 }
    expect(distanceFromBottom(m)).toBe(FOLLOW_THRESHOLD_PX)
    expect(shouldFollowBottom(m)).toBe(true)
  })

  it('stops following once the user scrolls up past the threshold', () => {
    // 500px up — the user is reading; a token must NOT yank them down.
    expect(shouldFollowBottom({ scrollHeight: 1000, scrollTop: 300, clientHeight: 200 })).toBe(
      false
    )
  })

  it('honors a custom threshold', () => {
    const m = { scrollHeight: 1000, scrollTop: 750, clientHeight: 200 } // 50px from bottom
    expect(shouldFollowBottom(m, 40)).toBe(false)
    expect(shouldFollowBottom(m, 60)).toBe(true)
  })

  it('exposes a small default slack', () => {
    expect(FOLLOW_THRESHOLD_PX).toBeGreaterThan(0)
    expect(FOLLOW_THRESHOLD_PX).toBeLessThan(400)
  })

  const at = (scrollTop: number, scrollHeight = 1000): Parameters<typeof afterScroll>[2] => ({
    scrollTop,
    scrollHeight,
    clientHeight: 200
  })

  it('leaves the person where they scrolled up to, however little and while the content grows', () => {
    expect(afterScroll(true, at(800), at(790), true)).toBe('stay')
    expect(afterScroll(true, at(800), at(760, 1100), true)).toBe('stay')
  })

  it('goes back when the browser moved the view up by itself', () => {
    expect(afterScroll(true, at(800), at(700, 1050), false)).toBe('return')
  })

  it('leaves a move nobody is known to have made over content of the same size', () => {
    // A screen reader moves the view without a wheel or a key.
    expect(afterScroll(true, at(800), at(300), false)).toBe('stay')
  })

  it('follows again only when the view comes down near the bottom', () => {
    expect(afterScroll(false, at(500), at(750), true)).toBe('follow')
    expect(afterScroll(false, at(500), at(600), true)).toBe('stay')
    expect(afterScroll(false, at(790), at(780), true)).toBe('stay')
  })

  it('knows the keys that move the view up, but not inside a field', () => {
    const press = (key: string, target: Element, shiftKey = false): boolean =>
      scrollsUp({ key, shiftKey, target, defaultPrevented: false })
    const page = document.body
    const field = document.createElement('textarea')
    for (const key of ['PageUp', 'ArrowUp', 'Home', 'Tab']) expect(press(key, page)).toBe(true)
    expect(press(' ', page, true)).toBe(true)
    expect(press(' ', page)).toBe(false)
    expect(press('PageDown', page)).toBe(false)
    expect(press('ArrowUp', field)).toBe(false)
    expect(press('Tab', field)).toBe(true)
  })
})
