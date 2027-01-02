// @vitest-environment jsdom

// The chat keeps to the newest words until the person scrolls up, and only the person ends that:
// a finished answer is laid out again, which moves the view by itself.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetTaskSessionStoreForTests } from '../../lib/task-session-store'
import { clearRegisteredSlots } from '../../bootstrap/slotRegistry'
import { ChatBoundary, installBoundary, renderChat, send } from './harness/chat-boundary'

// jsdom lays nothing out: sizes and scrollIntoView are the browser's part.
const VIEW = 600
let height = 0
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
  height = 1_700
  boundary.emit(0, 'Once upon a time.')
  boundary.resolve(0, 'Once upon a time.')
  await waitFor(() => expect(atEnd()).toBe(true))
  return { boundary, user }
}

describe('<MemoryChat/> follows the newest message', () => {
  beforeEach(() => {
    height = 0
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
    clearRegisteredSlots()
  })

  it('goes on after a finished answer got shorter and grew again', async () => {
    const { boundary, user } = await finishedAnswer()
    // Shorter for a moment: the browser moves the view up. Its scroll event comes with the next
    // frame, when the answer has already grown past it.
    height = 1_600
    view.scrollTop = 1_600 - VIEW
    height = 1_750
    fireEvent.scroll(view)

    await send('And then?', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    height = 1_950
    boundary.emit(1, 'They lived happily.')
    boundary.resolve(1, 'They lived happily.')
    await waitFor(() => expect(atEnd()).toBe(true))
    expect(screen.queryByRole('button', { name: 'Scroll to latest message' })).toBeNull()
  })

  // An answer being written grows all the time: when the person's scroll is told, the messages have
  // often grown since the view was last taken to their end.
  it.each([
    ['a small notch of the wheel', () => fireEvent.wheel(view, { deltaY: -40 }), 40],
    ['Page Up', () => fireEvent.keyDown(document.body, { key: 'PageUp' }), 500],
    ['a finger', () => fireEvent.touchMove(view), 60],
    ['the scroll bar', () => fireEvent.pointerDown(view), 300]
  ])('stays where %s took it while an answer is still growing', async (_name, move, by) => {
    const { boundary, user } = await finishedAnswer()
    await send('And then?', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    height = 1_950
    boundary.emit(1, 'They lived')
    await waitFor(() => expect(atEnd()).toBe(true))

    move()
    const there = view.scrollTop - by
    view.scrollTop = there
    height = 2_050
    fireEvent.scroll(view)
    boundary.emit(1, ' happily')
    await screen.findByText('They lived happily')
    boundary.resolve(1, 'They lived happily.')
    await screen.findByText('They lived happily.')
    expect(view.scrollTop).toBe(there)

    // Back at the newest line, the next words are followed again.
    await user.click(screen.getByRole('button', { name: 'Scroll to latest message' }))
    expect(atEnd()).toBe(true)
  })

  // On a busy computer the next words can land before the browser has told of the person's move.
  it('a move of the scroll bar counts although new words land before it is told', async () => {
    const { boundary, user } = await finishedAnswer()
    await send('And then?', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    height = 1_950
    boundary.emit(1, 'They lived')
    await waitFor(() => expect(atEnd()).toBe(true))

    fireEvent.pointerDown(view)
    const there = view.scrollTop - 30
    view.scrollTop = there
    height = 2_050
    boundary.emit(1, ' happily')
    await screen.findByText('They lived happily')
    fireEvent.scroll(view)
    expect(view.scrollTop).toBe(there)
    boundary.resolve(1, 'They lived happily.')
    await screen.findByText('They lived happily.')
    expect(view.scrollTop).toBe(there)
  })

  it('stays where the person scrolled to, while the next answer comes in', async () => {
    const { boundary, user } = await finishedAnswer()
    view.scrollTop = 200
    fireEvent.scroll(view)

    await send('And then?', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    height = 1_950
    boundary.emit(1, 'They lived happily.')
    boundary.resolve(1, 'They lived happily.')
    await screen.findByText('They lived happily.')
    expect(view.scrollTop).toBe(200)
    expect(screen.getByRole('button', { name: 'Scroll to latest message' })).toBeTruthy()
  })
})
