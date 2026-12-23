import { describe, expect, it } from 'vitest'
import { nestedRepeat } from '../fs-ops'

// The guard that refuses a search pattern which backtracks exponentially before it reaches files.
describe('nestedRepeat', () => {
  it('flags a quantified group that itself repeats or alternates', () => {
    for (const pattern of ['(a+)+', '(a*)*b', '(a|aa)+', '(?:x+)*', '(?<word>\\w+)+$', '(a{2,})+', '(a+) +', '(a?){3}'])
      expect(nestedRepeat(pattern), pattern).toBe(true)
  })

  it('lets ordinary patterns through', () => {
    for (const pattern of ['a+b', '(abc)+', '(a|b)', 'foo(bar)?', '\\(a+\\)+', '[(a+)]', '(a+)b+', 'x{2}'])
      expect(nestedRepeat(pattern), pattern).toBe(false)
  })

  it('answers a long hostile pattern at once', () => {
    const started = performance.now()
    expect(nestedRepeat(`(${'a'.repeat(50_000)}`)).toBe(false)
    expect(performance.now() - started).toBeLessThan(200)
  })
})
