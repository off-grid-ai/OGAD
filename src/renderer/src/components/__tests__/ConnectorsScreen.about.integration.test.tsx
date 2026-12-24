// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(cleanup)

// The preload bridge is the boundary: a saved list that a connect adds to.
describe('connector details', () => {
  it('says what Alfred does, connects from the panel and shows it as connected', async () => {
    const saved: Record<string, unknown>[] = []
    ;(window as unknown as { api: unknown }).api = {
      mcpList: async () => [...saved],
      mcpAdd: async (entry: { name: string; url: string; transport: string }) => {
        saved.push({ ...entry, id: 7, enabled: 1, status: 'ok', tools: '[]' })
        return 7
      },
      mcpTest: vi.fn(async () => ({ ok: true }))
    }
    // The screen reads the bridge once, when it loads.
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: 'About Alfred' }))
    const panel = await screen.findByRole('dialog', { name: 'About Alfred' })
    expect(within(panel).getByText('Find where buyers drop off')).toBeTruthy()
    expect(within(panel).getByText(/Free to start/)).toBeTruthy()

    await user.click(within(panel).getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(within(panel).getByText('Connected')).toBeTruthy())
    expect(saved[0]?.url).toBe('https://www.wednesday.is/api/mcp')
  })
})
