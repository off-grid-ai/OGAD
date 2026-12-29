// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectorSecretsForm } from '../ConnectorSecretsForm'

afterEach(cleanup)

// A new list on every render, as a caller that maps its catalog would pass.
const secrets = (): { key: string; label: string }[] => [
  { key: 'API_KEY', label: 'API key' },
  { key: 'TEAM_ID', label: 'Team ID' }
]

describe('connector secret fields', () => {
  it('takes typed secrets and hands them over on Connect', async () => {
    const connected: Record<string, string>[] = []
    const user = userEvent.setup()
    render(
      <ConnectorSecretsForm
        secrets={secrets()}
        onConnect={(values) => connected.push(values)}
        onCancel={() => {}}
      />
    )

    await user.type(screen.getByLabelText('API key'), ' key-1')
    await user.type(screen.getByLabelText('Team ID'), 'team-2')
    await user.click(screen.getByRole('button', { name: 'Connect' }))

    expect(connected).toEqual([{ API_KEY: ' key-1', TEAM_ID: 'team-2' }])
  })

  it('keeps what was typed when the screen around it renders again', async () => {
    const connected: Record<string, string>[] = []
    const user = userEvent.setup()
    const form = (connecting: boolean): React.JSX.Element => (
      <ConnectorSecretsForm
        secrets={secrets()}
        connecting={connecting}
        onConnect={(values) => connected.push(values)}
        onCancel={() => {}}
      />
    )
    const { rerender } = render(form(false))
    rerender(form(true))
    rerender(form(false))
    await user.type(screen.getByLabelText('API key'), 'key-1')
    rerender(form(true))
    rerender(form(false))

    expect(screen.getByLabelText<HTMLInputElement>('API key').value).toBe('key-1')
    await user.click(screen.getByRole('button', { name: 'Connect' }))
    expect(connected[0]?.API_KEY).toBe('key-1')
  })
})
