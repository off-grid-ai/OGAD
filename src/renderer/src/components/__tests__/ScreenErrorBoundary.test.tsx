// @vitest-environment jsdom

/**
 * A screen that throws while rendering stays a screen with a message and Try again, never a
 * black window, and the error goes to the crash report bridge (Wyckson, 2026-12-21: opening
 * a connector turned the whole app black).
 */
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PageShell } from '../PageShell'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

let broken = true
function Flaky(): React.JSX.Element {
  if (broken) throw new Error('tools.map is not a function')
  return <p>Connectors loaded</p>
}

describe('a screen that crashes', () => {
  it('shows what happened inside the page, reports it, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const reportError = vi.fn()
    ;(window as unknown as { api: unknown }).api = { analytics: { reportError } }
    broken = true
    const user = userEvent.setup()
    render(
      <div>
        <nav>Sidebar</nav>
        <PageShell title="Connectors">
          <Flaky />
        </PageShell>
      </div>
    )

    expect(screen.getByRole('alert').textContent).toContain('This screen hit a problem.')
    expect(screen.getByText('tools.map is not a function')).toBeTruthy()
    // The rest of the app is still there: the page title and the sidebar.
    expect(screen.getByText('Sidebar')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Connectors' })).toBeTruthy()
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'tools.map is not a function' })
    )

    broken = false
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.getByText('Connectors loaded')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
