// @vitest-environment jsdom

/**
 * A connector's detail view without Pro.
 *
 * Syncing a connector into memory is Pro, and only Pro's main process answers it. Without Pro the
 * screen must not ask for synced items or offer Sync: both ended in "No handler registered". The real
 * connectors screen runs; the preload API is the only fake and answers as Electron does without Pro.
 */
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it } from 'vitest'

afterEach(cleanup)

it('opens a connector without calling or offering what only Pro answers', async () => {
  const unanswered: string[] = []
  const noHandler = (channel: string) => async (): Promise<never> => {
    unanswered.push(channel)
    throw new Error(`Error invoking remote method '${channel}': Error: No handler registered`)
  }
  ;(window as unknown as { api: unknown }).api = {
    isPro: false,
    mcpList: async () => [
      {
        id: 7,
        name: 'Gmail',
        transport: 'http',
        command: null,
        args: null,
        url: 'https://gmail.example/mcp',
        enabled: 1,
        status: 'ok',
        status_detail: null,
        tools: JSON.stringify([{ name: 'search_mail', description: 'Search mail' }]),
        last_synced: null,
        synced_count: 0
      }
    ],
    mcpItems: noHandler('mcp:items'),
    mcpIngest: noHandler('mcp:ingest')
  }
  const { ConnectorsScreen } = await import('../ConnectorsScreen')
  render(<ConnectorsScreen />)

  await userEvent.click(await screen.findByRole('button', { name: /Gmail.*connected/i }))

  await screen.findByText(/Tools · 1/)
  expect(unanswered).toEqual([])
  expect(screen.queryByRole('button', { name: 'Sync recent' })).toBeNull()
  expect(screen.queryByText(/Synced data/)).toBeNull()
})
