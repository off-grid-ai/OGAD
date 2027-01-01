// @vitest-environment jsdom

// The chat keeps to the newest words until the person scrolls up, and only the person ends that:
// a finished answer is laid out again, which moves the view by itself.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetTaskSessionStoreForTests } from '../../lib/task-session-store'
import { clearRegisteredSlots } from '../../bootstrap/slotRegistry'
import { ChatBoundary, installBoundary, renderChat, send } from './harness/chat-boundary'

// jsdom lays nothing out: sizes, the size watcher and scrollIntoView are the browser's part.
const VIEW = 600
let height = 0
let watchers: Array<() => void> = []
/** The messages get this tall; the browser tells of it once they are laid out. */
const layOut = (next: number): void => {
  height = next
  act(() => watchers.forEach((notify) => notify()))
}
let view: HTMLElement
const atEnd = (): boolean => view.scrollTop === height - VIEW

async function finishedAnswer(): Promise<{
  boundary: ChatBoundary
  user: ReturnType<typeof userEvent.setup>
}> {
  const boundary = new ChatBoundary()
  installBoundary(boundary)
  const user = userEvent.setup()
  renderChat({ conversationId: 'conversation-a' })
  await send('Tell me a story', user)
  await waitFor(() => expect(boundary.calls).toHaveLength(1))
  layOut(1_700)
  boundary.emit(0, 'Once upon a time.')
  boundary.resolve(0, 'Once upon a time.')
  await waitFor(() => expect(atEnd()).toBe(true))
  return { boundary, user }
}

describe('<MemoryChat/> follows the newest message', () => {
  beforeEach(() => {
    height = 0
    watchers = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly notify: () => void
        constructor(notify: (entries: unknown[]) => void) {
          this.notify = () => notify([])
        }
        observe(): void {
          watchers.push(this.notify)
        }
        unobserve(): void {}
        disconnect(): void {
          watchers = watchers.filter((one) => one !== this.notify)
        }
      }
    )
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => VIEW)
    ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = function (
      this: HTMLElement
    ) {
      const area = this.closest<HTMLElement>('.overflow-y-auto')
      if (!area) return
      view = area
      area.scrollTop = Math.max(0, height - VIEW)
    }
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback): number => {
      callback(0)
      return 1
    }
    resetTaskSessionStoreForTests()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    clearRegisteredSlots()
  })

  it('goes on after a finished answer got shorter and grew again', async () => {
    const { boundary, user } = await finishedAnswer()
    // Shorter for a moment: the browser moves the view up. Its scroll event comes with the next
    // frame, when the answer has already grown past it.
    layOut(1_600)
    view.scrollTop = 1_600 - VIEW
    height = 1_750
    fireEvent.scroll(view)
    layOut(1_750)

    await send('And then?', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    layOut(1_950)
    boundary.emit(1, 'They lived happily.')
    boundary.resolve(1, 'They lived happily.')
    await waitFor(() => expect(atEnd()).toBe(true))
    expect(screen.queryByRole('button', { name: 'Scroll to latest message' })).toBeNull()
  })

  it('stays where the person scrolled to, while the next answer comes in', async () => {
    const { boundary, user } = await finishedAnswer()
    view.scrollTop = 200
    fireEvent.scroll(view)

    await send('And then?', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    layOut(1_950)
    boundary.emit(1, 'They lived happily.')
    boundary.resolve(1, 'They lived happily.')
    await screen.findByText('They lived happily.')
    expect(view.scrollTop).toBe(200)
    expect(screen.getByRole('button', { name: 'Scroll to latest message' })).toBeTruthy()
  })
})
