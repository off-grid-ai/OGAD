// @vitest-environment jsdom

/**
 * The Connected list shows each connection's On/Off and turns it on or off in place, and several
 * picked together are turned on or off at once (Wyckson, 2026-12-21).
 *
 * The real connectors screen runs; the main-process connector service is the only fake, keeping
 * its connections in memory behind the preload API. The test reads what the screen shows and
 * what the service holds afterwards.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { CONNECTIONS_CHANGED_EVENT } from '../useQuickConnection'

afterEach(() => cleanup())

interface Row {
  id: number
  name: string
  transport: 'http'
  command: null
  args: null
  url: string
  enabled: number
  status: string
  status_detail: null
  tools: string
  last_synced: null
  synced_count: number
}

const rows: Row[] = []
const row = (id: number, name: string, enabled: number): Row => ({
  id,
  name,
  transport: 'http',
  command: null,
  args: null,
  url: `https://${id}.example.test/mcp`,
  enabled,
  status: 'ok',
  status_detail: null,
  tools: JSON.stringify([{ name: 'search' }]),
  last_synced: null,
  synced_count: 0
})

function install(): void {
  rows.splice(0, rows.length, row(1, 'Team notes', 1), row(2, 'Bug tracker', 0), row(3, 'Wiki', 0))
  ;(window as unknown as { api: unknown }).api = {
    mcpList: async () => rows.map((r) => ({ ...r })),
    mcpSetEnabled: async (id: number, enabled: boolean) => {
      rows.find((r) => r.id === id)!.enabled = enabled ? 1 : 0
    }
  }
}

const enabledOf = (name: string): number => rows.find((r) => r.name === name)!.enabled

describe('Connected list: On/Off at a glance', () => {
  it('shows each connection On or Off and switches one without opening it', async () => {
    install()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    const notes = await screen.findByRole('switch', { name: 'Team notes on' })
    const bugs = screen.getByRole('switch', { name: 'Bug tracker on' })
    expect(notes.getAttribute('aria-checked')).toBe('true')
    expect(bugs.getAttribute('aria-checked')).toBe('false')

    await user.click(bugs)
    await waitFor(() => expect(enabledOf('Bug tracker')).toBe(1))
    await waitFor(() =>
      expect(
        screen.getByRole('switch', { name: 'Bug tracker on' }).getAttribute('aria-checked')
      ).toBe('true')
    )
    // Still on the list: the switch did not open the connection.
    expect(screen.getByRole('button', { name: 'Select' })).toBeTruthy()
  })

  it('turns several picked connections on at once, and leaves the rest alone', async () => {
    install()
    rows.find((r) => r.name === 'Team notes')!.enabled = 0
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(screen.getByRole('checkbox', { name: 'Select Bug tracker' }))
    await user.click(screen.getByRole('checkbox', { name: 'Select Wiki' }))
    expect(screen.getByText('2 selected')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(enabledOf('Bug tracker')).toBe(1))
    expect(enabledOf('Wiki')).toBe(1)
    // Not picked, so untouched.
    expect(enabledOf('Team notes')).toBe(0)
    // The picking ends once it is done.
    await waitFor(() => expect(screen.queryByText(/selected$/)).toBeNull())
  })

  it('Select all then Turn off turns every connection off', async () => {
    install()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(screen.getByRole('button', { name: 'Select all' }))
    await user.click(screen.getByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(rows.every((r) => r.enabled === 0)).toBe(true))
  })

  it('a preview connection gets no switch and is never turned on by Select all', async () => {
    install()
    // Discord is in the catalog as a preview: not ready yet.
    rows.push({ ...row(4, 'Discord', 0), url: 'https://discord.example.test/mcp' })
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: 'Select' }))
    expect(screen.queryByRole('switch', { name: 'Discord on' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: 'Select Discord' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Select all' }))
    await user.click(screen.getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(enabledOf('Wiki')).toBe(1))
    expect(enabledOf('Discord')).toBe(0)
  })

  it('keeps Done in reach when only one connection is left while selecting', async () => {
    install()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: 'Select' }))
    // Two connections go away elsewhere (another screen removed them); the list reloads.
    rows.splice(1, 2)
    window.dispatchEvent(new Event(CONNECTIONS_CHANGED_EVENT))
    await waitFor(() => expect(screen.queryByText('Wiki')).toBeNull())
    await user.click(screen.getByRole('button', { name: 'Done' }))
    // Done ends picking: no checkbox, no toolbar, and the row opens again.
    expect(screen.queryByRole('checkbox', { name: 'Select Team notes' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
    expect(screen.getByRole('switch', { name: 'Team notes on' })).toBeTruthy()
  })

  it('tells the other connection views when a connection is turned on or off', async () => {
    install()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    let told = 0
    const listen = (): void => {
      told += 1
    }
    window.addEventListener(CONNECTIONS_CHANGED_EVENT, listen)
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('switch', { name: 'Wiki on' }))
    await waitFor(() => expect(told).toBe(1))
    await user.click(screen.getByRole('button', { name: 'Select' }))
    await user.click(screen.getByRole('button', { name: 'Select all' }))
    await user.click(screen.getByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(told).toBe(2))
    window.removeEventListener(CONNECTIONS_CHANGED_EVENT, listen)
  })
})
