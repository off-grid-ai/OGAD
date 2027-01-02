// @vitest-environment jsdom

/**
 * A connector's detail view with Pro: one that is read live has nothing to sync, so it offers no
 * Sync, no ask field and no synced items. One that holds your data keeps all three. The real
 * connectors screen runs; the preload API is the only fake.
 */
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it } from 'vitest'

const row = (id: number, name: string, liveOnly: boolean): object => ({
  id,
  name,
  transport: 'http',
  command: null,
  args: null,
  url: `https://${id}.example/mcp`,
  enabled: 1,
  status: 'ok',
  status_detail: null,
  tools: JSON.stringify([{ name: 'list_runs', description: 'List runs' }]),
  last_synced: null,
  synced_count: 3,
  liveOnly
})

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = {
    isPro: true,
    mcpList: async () => [row(1, 'Buyer tests', true), row(2, 'Mailbox', false)],
    mcpItems: async () => []
  }
})
afterEach(cleanup)

const open = async (name: RegExp): Promise<void> => {
  const { ConnectorsScreen } = await import('../ConnectorsScreen')
  render(<ConnectorsScreen />)
  await userEvent.click(await screen.findByRole('button', { name }))
  await screen.findByText(/Tools · 1/)
}

it('offers nothing to sync on a connector that is read live', async () => {
  await open(/Buyer tests.*connected/i)
  expect(screen.queryByRole('button', { name: 'Sync recent' })).toBeNull()
  expect(screen.queryByRole('textbox', { name: /ask/i })).toBeNull()
  expect(screen.queryByPlaceholderText(/^Ask /)).toBeNull()
  expect(screen.queryByText(/Synced data/)).toBeNull()
  expect(screen.getByText(/Read live when you ask/)).toBeTruthy()
})

it('keeps Sync, the ask field and the synced items on a connector that holds your data', async () => {
  await open(/Mailbox.*connected/i)
  expect(screen.getByRole('button', { name: 'Sync recent' })).toBeTruthy()
  expect(screen.getByPlaceholderText(/^Ask Mailbox for/)).toBeTruthy()
  expect(screen.getByText(/Synced data/)).toBeTruthy()
})
