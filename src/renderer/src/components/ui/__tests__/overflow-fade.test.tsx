// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OverflowFade } from '../overflow-fade'

// jsdom lays nothing out: the sizes, the size watcher and scrollIntoView are the browser's part.
const size = { clientHeight: 200, scrollHeight: 600 }
let watchers: Array<() => void> = []
const shown = vi.fn()

function resize(next: Partial<typeof size>): void {
  Object.assign(size, next)
  act(() => watchers.forEach((notify) => notify()))
}

beforeEach(() => {
  Object.assign(size, { clientHeight: 200, scrollHeight: 600 })
  watchers = []
  shown.mockReset()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly notify: () => void) {
        watchers.push(notify)
      }
      observe(): void {}
      disconnect(): void {
        watchers = watchers.filter((one) => one !== this.notify)
      }
    }
  )
  for (const key of ['clientHeight', 'scrollHeight'] as const)
    vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(() => size[key])
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    shown(this.textContent)
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const Menu = ({ current }: { current: string }): React.ReactElement => (
  <OverflowFade className="area" edges="both" current={current}>
    {['Chat', 'Notes', 'Models'].map((page) => (
      <button key={page} aria-current={page === current ? 'page' : undefined}>
        {page}
      </button>
    ))}
  </OverflowFade>
)
const area = (): HTMLElement => screen.getByRole('button', { name: 'Chat' }).parentElement!
const scrollTo = (top: number): void => {
  area().scrollTop = top
  fireEvent.scroll(area())
}
const more = (): string | undefined => area().dataset.more

describe('OverflowFade', () => {
  it('fades only the edges that have more past them', () => {
    render(<Menu current="Chat" />)
    expect(more()).toBe('below')
    scrollTo(150)
    expect(more()).toBe('above below')
    scrollTo(400)
    expect(more()).toBe('above')
    scrollTo(0)
    resize({ clientHeight: 600 })
    expect(more()).toBe('')
  })

  it('brings the current page into view on opening, on a page change and on a zoom', () => {
    const { rerender } = render(<Menu current="Notes" />)
    expect(shown.mock.calls).toEqual([['Notes']])
    rerender(<Menu current="Models" />)
    expect(shown).toHaveBeenLastCalledWith('Models')
    shown.mockReset()
    resize({ clientHeight: 120 })
    expect(shown.mock.calls).toEqual([['Models']])
  })

  it('leaves the area where a person scrolled it, also when a section opens', () => {
    render(<Menu current="Chat" />)
    shown.mockReset()
    scrollTo(300)
    resize({ scrollHeight: 900 })
    expect(shown).not.toHaveBeenCalled()
  })
})
