import { describe, expect, it } from 'vitest'
import { chunk, columnsFor, columnsForSpace } from '../tileColumns'

describe('picture tile columns', () => {
  it('before measuring: one row up to three, two by two for four', () => {
    expect([1, 2, 3, 4, 5, 7].map(columnsFor)).toEqual([1, 2, 3, 2, 3, 4])
  })

  it('a wide short band lays pictures side by side', () => {
    expect(columnsForSpace(3, 1200, 220)).toBe(3)
  })

  it('a tall narrow column stacks them', () => {
    expect(columnsForSpace(3, 400, 1000)).toBe(1)
  })

  it('a half window shows four as two by two, never a row with a lone hole', () => {
    expect(columnsForSpace(4, 600, 640)).toBe(2)
    // Five: three then two, not four then one.
    expect(columnsForSpace(5, 1400, 640)).toBe(3)
  })

  it('splits into rows', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
  })
})
