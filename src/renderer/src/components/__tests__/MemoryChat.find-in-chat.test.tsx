// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatBoundary, installBoundary, renderChat } from './harness/chat-boundary'

const FIND = 'Find in this chat'

async function openChat(): Promise<void> {
  const boundary = new ChatBoundary()
  boundary.messages['conversation-a'] = [
    { id: 1, role: 'user', content: 'When does the ferry leave?', context: { unified: [] } },
    {
      id: 2,
      role: 'assistant',
      content: 'The **ferry** leaves at noon.\n\nBring a coat. The Ferry is cold.',
      context: { unified: [] }
    }
  ]
  installBoundary(boundary)
  renderChat({ conversationId: 'conversation-a' })
  await screen.findByText('When does the ferry leave?')
  await screen.findByText(/Bring a coat/)
}

const openFind = (): void => {
  fireEvent.keyDown(window, { key: 'f', ctrlKey: true })
}

describe('find in the open chat', () => {
  beforeEach(() => {
    ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback): number => {
      callback(0)
      return 1
    }
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('counts every match whatever its case, and steps through them both ways', async () => {
    const user = userEvent.setup()
    await openChat()
    expect(screen.queryByRole('search', { name: FIND })).toBeNull()
    openFind()
    const bar = await screen.findByRole('search', { name: FIND })
    const input = within(bar).getByRole('textbox', { name: FIND })
    await waitFor(() => expect(document.activeElement).toBe(input))

    await user.type(input, 'ferry')
    const count = within(bar).getByRole('status')
    expect(count.textContent).toBe('1 of 3')
    await user.keyboard('{Enter}')
    expect(count.textContent).toBe('2 of 3')
    await user.keyboard('{Shift>}{Enter}{Enter}{/Shift}')
    expect(count.textContent).toBe('3 of 3')
  })

  it('finds words across bold text, never across two paragraphs, and says when there is nothing', async () => {
    const user = userEvent.setup()
    await openChat()
    openFind()
    const bar = await screen.findByRole('search', { name: FIND })
    const input = within(bar).getByRole('textbox', { name: FIND })
    const count = within(bar).getByRole('status')
    await user.type(input, 'the ferry leaves')
    expect(count.textContent).toBe('1 of 1')
    await user.clear(input)
    await user.type(input, 'noon. bring')
    expect(count.textContent).toBe('No matches')
  })

  it('closes on Escape, and leaves the text-cursor key alone on a Mac', async () => {
    const user = userEvent.setup()
    await openChat()
    openFind()
    await screen.findByRole('search', { name: FIND })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('search', { name: FIND })).toBeNull()

    ;(window as unknown as { api: { platform: string } }).api.platform = 'darwin'
    openFind()
    expect(screen.queryByRole('search', { name: FIND })).toBeNull()
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    expect(await screen.findByRole('search', { name: FIND })).toBeTruthy()
  })
})
