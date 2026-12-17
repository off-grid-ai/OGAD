// @vitest-environment jsdom

/**
 * A connector can be changed and removed from its detail view.
 *
 * The real connectors screen runs; the main-process connector service is the only fake, keeping
 * its connectors in memory and answering over the preload API the way it does in the app. The
 * test reads what the screen shows and what the service holds afterwards.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'

afterEach(() => {
  cleanup()
})

interface Row {
  id: number
  name: string
  transport: 'http' | 'stdio'
  command: string | null
  args: string | null
  url: string | null
  enabled: number
  status: string
  status_detail: string | null
  tools: string | null
  last_synced: null
  synced_count: number
  apiKeyHeader?: string | null
}

// The screen reads window.api once, when it is first imported, so the service is one object
// whose connectors are reset for each test.
const rows: Row[] = []
const keys = new Map<number, { header: string; value: string } | null>()

function installConnectorService(): { rows: Row[] } {
  rows.splice(
    0,
    rows.length,
    ...([
      {
        id: 3,
        name: 'Team notes',
        transport: 'http',
        command: null,
        args: null,
        url: 'https://notes.example.test/mcp',
        enabled: 1,
        status: 'ok',
        status_detail: null,
        tools: JSON.stringify([{ name: 'search_notes' }]),
        last_synced: null,
        synced_count: 0
      }
    ] satisfies Row[])
  )
  ;(window as unknown as { api: unknown }).api = {
    mcpAdd: async (added: { name: string; transport: 'http' | 'stdio'; url?: string }) => {
      rows.push({
        id: 9,
        name: added.name,
        transport: added.transport,
        command: null,
        args: null,
        url: added.url ?? null,
        enabled: 1,
        status: 'unknown',
        status_detail: null,
        tools: null,
        last_synced: null,
        synced_count: 0
      })
      return 9
    },
    mcpSetApiKey: async (id: number, key: { header: string; value: string } | null) => {
      keys.set(id, key)
      rows.find((r) => r.id === id)!.apiKeyHeader = key?.header ?? null
    },
    mcpTest: async (id: number) => {
      const ok = keys.get(id)?.value === 'made-up-key'
      Object.assign(
        rows.find((r) => r.id === id)!,
        ok
          ? { status: 'ok', status_detail: null }
          : { status: 'error', status_detail: '401: the server refused the API key.' }
      )
      return { ok, tools: [] }
    },
    mcpList: async () => rows.map((row) => ({ ...row })),
    mcpItems: async () => [],
    mcpUpdate: async (id: number, changes: { name?: string; url?: string }) => {
      const row = rows.find((r) => r.id === id)!
      if (!changes.name?.trim()) throw new Error('Enter a name.')
      const moved = changes.url !== undefined && changes.url !== row.url
      Object.assign(row, {
        name: changes.name.trim(),
        url: changes.url ?? row.url,
        ...(moved
          ? {
              tools: null,
              status: 'unknown',
              status_detail: 'Settings changed. Test the connection.'
            }
          : {})
      })
      return { ...row }
    },
    mcpRemove: async (id: number) => {
      rows.splice(
        rows.findIndex((r) => r.id === id),
        1
      )
    }
  }
  return { rows }
}

describe('connector edit and remove', () => {
  it('adds a web server with an API key, and a refused key is changed in place', async () => {
    installConnectorService()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: 'Custom' }))
    await user.type(screen.getByPlaceholderText('Name'), 'Orders')
    await user.type(
      screen.getByPlaceholderText('https://mcp.example.com/endpoint'),
      'https://orders.example.test/mcp'
    )
    await user.click(screen.getByRole('radio', { name: 'API key' }))
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Paste the API key')

    await user.type(screen.getByLabelText('API key', { selector: 'input' }), 'old-key')
    const header = screen.getByLabelText('Header')
    await user.clear(header)
    await user.type(header, 'X-API-Key')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    expect(await screen.findByRole('heading', { name: 'Orders' })).toBeTruthy()
    expect(keys.get(9)).toEqual({ header: 'X-API-Key', value: 'old-key' })
    await user.click(await screen.findByRole('button', { name: 'Change token' }))
    const form = screen.getByRole('form', { name: 'Edit Orders' })
    await user.type(within(form).getByLabelText('API key', { selector: 'input' }), 'made-up-key')
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('connected')).toBeTruthy()
    expect(keys.get(9)).toEqual({ header: 'X-API-Key', value: 'made-up-key' })
  })

  it('renames a connector and moves it to a new address, which needs a new test', async () => {
    const service = installConnectorService()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: /Team notes.*connected/i }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const form = screen.getByRole('form', { name: 'Edit Team notes' })
    const name = within(form).getByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Shared notes')
    const address = within(form).getByLabelText('Server address')
    await user.clear(address)
    await user.type(address, 'https://notes2.example.test/mcp')
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('heading', { name: 'Shared notes' })).toBeTruthy()
    expect(screen.getByText('not tested')).toBeTruthy()
    expect(screen.queryByRole('form', { name: /Edit/ })).toBeNull()
    expect(service.rows[0]).toMatchObject({
      name: 'Shared notes',
      url: 'https://notes2.example.test/mcp',
      tools: null
    })
  })

  it('keeps the form open and says why when a change is refused', async () => {
    installConnectorService()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: /Team notes.*connected/i }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const form = screen.getByRole('form', { name: 'Edit Team notes' })
    await user.clear(within(form).getByLabelText('Name'))
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    expect(await within(form).findByText('Enter a name.')).toBeTruthy()
  })

  it('asks before removing, keeps the connector on Keep, and removes it on Remove', async () => {
    const service = installConnectorService()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: /Team notes.*connected/i }))
    await user.click(screen.getByRole('button', { name: 'Remove Team notes' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Remove Team notes?' })
    await user.click(within(confirm).getByRole('button', { name: 'Keep' }))
    expect(service.rows).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Remove Team notes' }))
    await user.click(
      within(screen.getByRole('alertdialog', { name: 'Remove Team notes?' })).getByRole('button', {
        name: 'Remove'
      })
    )
    await waitFor(() => expect(service.rows).toHaveLength(0))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Team notes/ })).toBeNull())
  })

  it('names a custom server by its host and its tools in words, and Escape steps back out', async () => {
    installConnectorService()
    const { ConnectorsScreen } = await import('../ConnectorsScreen')
    const user = userEvent.setup()
    render(<ConnectorsScreen />)

    await user.click(await screen.findByRole('button', { name: /Team notes.*connected/i }))
    expect(await screen.findByRole('heading', { name: 'Team notes' })).toBeTruthy()
    // The host, not the full address with its path; the tool id reads as words.
    expect(screen.getByText('notes.example.test')).toBeTruthy()
    expect(screen.queryByText('https://notes.example.test/mcp')).toBeNull()
    expect(screen.getByText('Search notes')).toBeTruthy()

    // Escape first closes what is open inside the detail, then the detail itself.
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('form', { name: 'Edit Team notes' })).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('form', { name: 'Edit Team notes' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Team notes' })).toBeTruthy()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Team notes' })).toBeNull())
    expect(await screen.findByRole('button', { name: /Team notes.*connected/i })).toBeTruthy()
  })
})
