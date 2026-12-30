// A shared meeting's link on a profile without Pro: Meetings opens to say what it is, however slowly the app starts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handOverShareLink } from '../share-link'

const LINK = `offgrid://meeting/${'a'.repeat(22)}/#${'k'.repeat(43)}`

describe('a shared meeting link without Pro', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens Meetings once, as soon as a window can show it', () => {
    let windowUp = false
    let opened = 0
    handOverShareLink(LINK, () => {
      if (windowUp) opened += 1
      return windowUp
    })
    vi.advanceTimersByTime(25_000)
    expect(opened).toBe(0)
    windowUp = true
    vi.advanceTimersByTime(30_000)
    expect(opened).toBe(1)
  })

  it('ignores a link that is not a shared meeting', () => {
    let asked = 0
    handOverShareLink('offgrid://meeting/short#key', () => {
      asked += 1
      return true
    })
    vi.advanceTimersByTime(60_000)
    expect(asked).toBe(0)
  })
})
