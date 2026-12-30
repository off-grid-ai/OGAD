// @vitest-environment jsdom

/** Opening the connectors screen tells nobody: every logo comes with the app, and the window may load none from outside. */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { createRendererContentSecurityPolicy } from '../../../../shared/renderer-csp'

afterEach(cleanup)

it('shows brand logos without asking another site for them', async () => {
  const connected = (name: string, id: number): object => ({
    id,
    name,
    transport: 'http',
    command: null,
    args: null,
    url: 'https://app.example/mcp',
    enabled: 1,
    status: 'ok',
    status_detail: null,
    tools: '[]',
    last_synced: null,
    synced_count: 0
  })
  ;(window as unknown as { api: unknown }).api = {
    isPro: false,
    mcpList: async () => ['Gmail', 'Notion', 'Linear', 'GitHub'].map(connected)
  }
  const { ConnectorsScreen } = await import('../ConnectorsScreen')
  const { container } = render(<ConnectorsScreen />)
  await screen.findAllByText('Gmail')
  await waitFor(() => expect(container.querySelectorAll('img').length).toBeGreaterThan(3))
  const outside = [...container.querySelectorAll('img')]
    .map((logo) => logo.getAttribute('src') ?? '')
    .filter((src) => /^(https?:)?\/\//.test(src))
  expect(outside).toEqual([])

  const images = createRendererContentSecurityPolicy('n').match(/img-src[^;]*/)?.[0] ?? ''
  expect(images.match(/https?:\/\/(?!127\.0\.0\.1|localhost)\S+/g)).toBeNull()
})
