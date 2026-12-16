// @vitest-environment jsdom
/**
 * The approval card for a command: Escape anywhere in it says no, and Edit puts the cursor in the
 * command. The preload stream and answer bridge are the only fakes; the store and the card are real.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceLive } from '../../../../../shared/workspace-contract'

let emit: (data: { type: string; streamId: string; workspace?: WorkspaceLive }) => void = () => {}
const answer = vi.fn(async () => true)

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = {
    onRagStream: (listener: typeof emit) => {
      emit = listener
      return () => {}
    },
    workspace: { answer }
  }
})
afterEach(() => {
  cleanup()
  answer.mockClear()
})

async function showCommandAsk(streamId: string, id: string): Promise<void> {
  const { WorkspaceLiveCards } = await import('../WorkspaceLiveCards')
  render(<WorkspaceLiveCards streamId={streamId} />)
  act(() =>
    emit({
      type: 'workspace',
      streamId,
      workspace: {
        kind: 'ask',
        ask: {
          kind: 'command',
          id,
          command: 'ls -la',
          shown: '~/Projects',
          description: 'Lists the files',
          reasons: [],
          offerRule: null,
          network: false
        }
      }
    })
  )
}

describe('the command approval card', () => {
  it('Escape from inside the card answers no', async () => {
    await showCommandAsk('c1', 'ask-c1')
    const card = screen.getByRole('group', { name: 'Waiting for your answer' })
    fireEvent.keyDown(card, { key: 'Escape' })
    expect(answer).toHaveBeenCalledWith('ask-c1', { choice: 'deny' })
  })

  it('Escape typed in the command editor also answers no', async () => {
    await showCommandAsk('c2', 'ask-c2')
    fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
    const editor = screen.getByRole('textbox', { name: 'Command' })
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(answer).toHaveBeenCalledWith('ask-c2', { choice: 'deny' })
  })

  it('Edit puts the cursor in the command', async () => {
    await showCommandAsk('c3', 'ask-c3')
    fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Command' }))
  })

  it('Edit scrolls the grown card into view, so Run stays reachable, in the mono face', async () => {
    const scrolled = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrolled
    try {
      await showCommandAsk('c4', 'ask-c4')
      fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
      expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' })
      expect(screen.getByRole('textbox', { name: 'Command' }).style.fontFamily).toBe(
        'var(--og-font-mono)'
      )
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })
})
