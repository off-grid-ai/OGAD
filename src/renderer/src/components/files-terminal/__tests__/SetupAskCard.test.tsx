// @vitest-environment jsdom
/**
 * The "Change to Off Grid AI" card: the assistant's setup change arrives on the chat stream, the
 * card says what changes and how to undo it, and Set it up / Not now go back to main as the answer.
 * The preload stream and answer bridge are the only fakes; the store and the card are real.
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

async function showCard(streamId: string, id: string): Promise<void> {
  const { WorkspaceLiveCards } = await import('../WorkspaceLiveCards')
  render(<WorkspaceLiveCards streamId={streamId} />)
  act(() =>
    emit({
      type: 'workspace',
      streamId,
      workspace: {
        kind: 'ask',
        ask: {
          kind: 'setup',
          id,
          title: 'Add the GitHub connector',
          items: ['Connect to https://api.githubcopilot.com/mcp/', 'If it needs a sign-in, your browser opens next.'],
          undo: 'You can remove it in Settings › Connectors.'
        }
      }
    })
  )
}

describe('the setup card', () => {
  it('shows what changes and the undo, and Set it up answers yes', async () => {
    await showCard('s1', 'ask-1')
    expect(screen.getByText('Add the GitHub connector')).toBeTruthy()
    expect(screen.getByText('Connect to https://api.githubcopilot.com/mcp/')).toBeTruthy()
    expect(screen.getByText('You can remove it in Settings › Connectors.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Set it up/ }))
    expect(answer).toHaveBeenCalledWith('ask-1', { choice: 'run' })
  })

  it('Not now answers no', async () => {
    await showCard('s2', 'ask-2')
    fireEvent.click(screen.getByRole('button', { name: /Not now/ }))
    expect(answer).toHaveBeenCalledWith('ask-2', { choice: 'deny' })
  })
})
