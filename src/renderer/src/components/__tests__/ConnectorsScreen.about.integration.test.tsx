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

  it('keeps waiting for its own sign-in when another connector finishes first', async () => {
    const saved: Record<string, unknown>[] = []
    const finish = new Map<number, () => void>()
    ;(window as unknown as { api: unknown }).api = {
      mcpList: async () => saved.map((row) => ({ ...row })),
      mcpAdd: async (entry: { name: string; url: string; transport: string }) => {
        const id = saved.length + 1
        saved.push({ ...entry, id, enabled: 1, status: 'unknown', tools: null })
        return id
      },
      mcpTest: (id: number) =>
        new Promise((resolve) => {
          finish.set(id, () => {
            saved.find((row) => row.id === id)!.status = 'ok'
            resolve({ ok: true })
          })
        })
    }
    vi.resetModules()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    const vercel = (await screen.findByText('Vercel')).closest('div.flex.flex-col') as HTMLElement
    await user.click(within(vercel).getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(finish.has(1)).toBe(true))
    await user.click(screen.getByRole('button', { name: 'About Alfred' }))
    const panel = await screen.findByRole('dialog', { name: 'About Alfred' })
    await user.click(within(panel).getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(finish.has(2)).toBe(true))

    finish.get(1)!()
    await screen.findByText('connected')
    expect(within(panel).queryByText('Connected')).toBeNull()
    expect(within(panel).getByRole('button', { name: /Cancel authorization/i })).toBeTruthy()

    finish.get(2)!()
    await waitFor(() => expect(within(panel).getByText('Connected')).toBeTruthy())
  })

  it('does not call it connected when only another server has its name', async () => {
    const row = { id: 7, name: 'Alfred', transport: 'http', enabled: 1, tools: '[]' }
    const saved: Record<string, unknown>[] = []
    let fail = (): void => {}
    ;(window as unknown as { api: unknown }).api = {
      mcpList: async () => saved.map((item) => ({ ...item })),
      mcpAdd: async (entry: object) => {
        saved.push({ ...entry, id: 8, enabled: 1, status: 'unknown', tools: null })
        return 8
      },
      mcpRemove: async (id: number) => {
        saved.splice(
          saved.findIndex((item) => item.id === id),
          1
        )
      },
      mcpTest: () =>
        new Promise((resolve) => {
          fail = () => resolve({ ok: false, error: 'No answer' })
        })
    }
    vi.resetModules()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)
    await user.click(await screen.findByRole('button', { name: 'About Alfred' }))
    const panel = await screen.findByRole('dialog', { name: 'About Alfred' })
    await user.click(within(panel).getByRole('button', { name: 'Connect' }))
    await within(panel).findByRole('button', { name: /Cancel authorization/i })
    saved.push({ ...row, url: 'https://another.example/mcp', status: 'ok' })
    fail()

    expect(await within(panel).findByRole('button', { name: 'Connect' })).toBeTruthy()
    await screen.findByRole('button', { name: /^Alfred/ })
    expect(within(panel).queryByText('Connected')).toBeNull()
    expect(saved.map((item) => item.id)).toEqual([7])
  })

  it('keeps a connector the user edited while its first sign-in was failing', async () => {
    const saved: Record<string, unknown>[] = []
    let fail = (): void => {}
    ;(window as unknown as { api: unknown }).api = {
      mcpList: async () => saved.map((item) => ({ ...item })),
      mcpAdd: async (entry: object) => {
        saved.push({ ...entry, id: 7, enabled: 1, status: 'unknown', tools: null })
        return 7
      },
      mcpRemove: async () => void saved.splice(0),
      mcpTest: () =>
        new Promise((resolve) => {
          fail = () => resolve({ ok: false, error: 'Authorization cancelled' })
        })
    }
    vi.resetModules()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)
    await user.click(await screen.findByRole('button', { name: 'About Alfred' }))
    const panel = await screen.findByRole('dialog', { name: 'About Alfred' })
    await user.click(within(panel).getByRole('button', { name: 'Connect' }))
    await within(panel).findByRole('button', { name: /Cancel authorization/i })
    saved[0]!.url = 'https://mine.example/mcp'
    fail()

    await waitFor(() =>
      expect(within(panel).queryByRole('button', { name: /Cancel authorization/i })).toBeNull()
    )
    expect(await screen.findByRole('button', { name: /^Alfred/ })).toBeTruthy()
    expect(saved[0]?.url).toBe('https://mine.example/mcp')
  })

  it('leaves out what a service receives once the connector points at another server', async () => {
    const row = { id: 7, name: 'Alfred', transport: 'http', enabled: 1, status: 'ok', tools: '[]' }
    let url = 'https://www.wednesday.is/api/mcp'
    ;(window as unknown as { api: unknown }).api = { mcpList: async () => [{ ...row, url }] }
    vi.resetModules()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    const first = render(<ConnectorsScreen />)
    await user.click(await screen.findByRole('button', { name: /^Alfred/ }))
    expect(await screen.findByText('What it receives')).toBeTruthy()
    first.unmount()

    url = 'https://another.example/mcp'
    render(<ConnectorsScreen />)
    await user.click(await screen.findByRole('button', { name: /^Alfred/ }))
    await screen.findByRole('button', { name: 'All integrations' })
    expect(screen.queryByText('What it receives')).toBeNull()
  })
})
