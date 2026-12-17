// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteVisionSettingsTab } from '../RemoteVisionSettingsTab'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('<RemoteVisionSettingsTab/>', () => {
  it('saves a media-only server and turns every remote modality off', async () => {
    let saved = {
      provider: 'local' as 'local' | 'openrouter',
      endpoint: '',
      model: '',
      hasApiKey: false,
      activeServerId: null as string | null,
      servers: [] as Array<Record<string, unknown>>
    }
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getRemoteVisionServer: async () => saved,
      testRemoteVisionServer: async () => ({
        ok: true,
        latencyMs: 12,
        models: [
          { id: 'image-maker', name: 'Image Maker', kind: 'image' },
          { id: 'listener', name: 'Listener', kind: 'transcription' },
          { id: 'speaker', name: 'Speaker', kind: 'voice' }
        ]
      }),
      setRemoteVisionServer: async (update: {
        provider: 'local' | 'openrouter'
        endpoint: string
        model: string
        name?: string
        mediaModels?: Record<string, string>
        modelCatalog?: unknown[]
        enabled?: boolean
      }) => {
        // As the main process saves it: off keeps the server, and the local model takes over.
        const enabled = update.enabled !== false
        saved =
          update.provider === 'local'
            ? {
                ...saved,
                provider: 'local',
                activeServerId: null,
                servers: saved.servers.map((server) => ({ ...server, enabled: false }))
              }
            : {
                provider: 'openrouter',
                endpoint: update.endpoint,
                model: update.model,
                hasApiKey: false,
                activeServerId: enabled ? 'media-server' : null,
                servers: [
                  {
                    id: 'media-server',
                    name: update.name,
                    provider: update.provider,
                    endpoint: update.endpoint,
                    model: update.model,
                    mediaModels: update.mediaModels,
                    modelCatalog: update.modelCatalog,
                    enabled,
                    hasApiKey: false,
                    screenFramesAllowed: false
                  }
                ]
              }
        return saved
      },
      removeRemoteVisionServer: async () => saved
    }

    render(<RemoteVisionSettingsTab />)
    await screen.findByText('Local model is active.')
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }))
    fireEvent.change(screen.getByLabelText('Server name'), { target: { value: 'Media provider' } })
    fireEvent.change(screen.getByLabelText('Address'), {
      target: { value: 'https://openrouter.ai/api/v1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await screen.findByText('Connected in 12 ms. 3 models found.')
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /^Other models/ }))
    await user.click(screen.getByRole('combobox', { name: 'image model' }))
    await user.click(await screen.findByRole('option', { name: 'Image Maker' }))
    await user.click(screen.getByRole('combobox', { name: 'transcription model' }))
    await user.click(await screen.findByRole('option', { name: 'Listener' }))
    await user.click(screen.getByRole('combobox', { name: 'voice model' }))
    await user.click(await screen.findByRole('option', { name: 'Speaker' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Server saved and active.')
    cleanup()
    render(<RemoteVisionSettingsTab />)
    await screen.findByDisplayValue('Media provider')
    expect(
      (screen.getByRole('combobox', { name: 'image model' }) as HTMLInputElement).value
    ).toContain('Image Maker')
    expect(
      (screen.getByRole('combobox', { name: 'transcription model' }) as HTMLInputElement).value
    ).toContain('Listener')
    expect(
      (screen.getByRole('combobox', { name: 'voice model' }) as HTMLInputElement).value
    ).toContain('Speaker')

    fireEvent.click(screen.getByRole('switch', { name: 'Use this server' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Server saved and off.')
    expect(
      screen.getByRole('switch', { name: 'Use this server' }).getAttribute('aria-checked')
    ).toBe('false')
  })

  it('tests and saves one remote vision configuration without exposing a stored key', async () => {
    const testRemoteVisionServer = vi.fn(async () => ({
      ok: true,
      latencyMs: 42,
      models: [
        { id: 'vision-model', name: 'Vision model', kind: 'text' },
        { id: 'new-vision-model', name: 'New vision model', kind: 'text' }
      ]
    }))
    const setRemoteVisionServer = vi.fn(async (update) => ({
      provider: update.provider,
      endpoint: update.endpoint,
      model: update.model,
      hasApiKey: true,
      activeServerId: update.serverId,
      servers: [
        {
          id: update.serverId,
          name: update.name,
          provider: update.provider,
          endpoint: update.endpoint,
          model: update.model,
          hasApiKey: true,
          screenFramesAllowed: update.screenFramesAllowed
        }
      ]
    }))
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getRemoteVisionServer: vi.fn(async () => ({
        provider: 'custom',
        endpoint: 'https://models.example/v1',
        model: 'vision-model',
        hasApiKey: true,
        activeServerId: 'server-1',
        servers: [
          {
            id: 'server-1',
            name: 'Models example',
            provider: 'custom',
            endpoint: 'https://models.example/v1',
            model: 'vision-model',
            hasApiKey: true,
            screenFramesAllowed: false
          }
        ]
      })),
      testRemoteVisionServer,
      setRemoteVisionServer,
      removeRemoteVisionServer: vi.fn()
    }

    render(<RemoteVisionSettingsTab />)

    expect(await screen.findByDisplayValue('https://models.example/v1')).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Remote server details' }).className).toContain(
      'lg:grid-cols-2'
    )
    // A saved server of the person's own: no cloud service is picked for it.
    expect(screen.getByRole('button', { name: 'OpenRouter' }).getAttribute('aria-pressed')).toBe('false')
    expect((screen.getByPlaceholderText(/stored key/i) as HTMLInputElement).value).toBe('')
    expect(screen.getByText(/Blocked until you allow it/i).textContent).toBe(
      'Blocked until you allow it. Web Use and Computer Use can send screen images with visible text, apps, and other content to this server.'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Change model' }))
    await screen.findByText('Connected in 42 ms. 2 models found.')
    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'new' } })
    expect(screen.queryByText('Vision model')).toBeNull()
    fireEvent.click(screen.getByText('New vision model'))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /^Other models/ }))
    fireEvent.click(screen.getByRole('switch', { name: 'Allow screen images' }))
    expect(
      screen.getByText(/can send screen images with visible text, apps, and other content/i)
        .textContent
    ).toBe(
      'Allowed after Save. Web Use and Computer Use can send screen images with visible text, apps, and other content to Models example at models.example.'
    )
    fireEvent.change(screen.getByLabelText('API key (optional)'), {
      target: { value: 'private-key' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(setRemoteVisionServer).toHaveBeenCalledWith({
        provider: 'custom',
        endpoint: 'https://models.example/v1',
        model: 'new-vision-model',
        mediaModels: { text: 'new-vision-model' },
        roleModels: {},
        modelCatalog: [
          { id: 'vision-model', name: 'Vision model', kind: 'text' },
          { id: 'new-vision-model', name: 'New vision model', kind: 'text' }
        ],
        name: 'Models example',
        serverId: 'server-1',
        apiKey: 'private-key',
        screenFramesAllowed: true,
        enabled: true
      })
    )
    expect((screen.getByLabelText('API key (optional)') as HTMLInputElement).value).toBe('')
  })

  it('groups the remote settings into sections, and a closed section says what is set inside', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getRemoteVisionServer: vi.fn(async () => ({
        provider: 'custom',
        endpoint: 'https://models.example/v1',
        model: 'vision-model',
        hasApiKey: false,
        activeServerId: 'server-1',
        servers: [
          {
            id: 'server-1',
            name: 'Models example',
            provider: 'custom',
            endpoint: 'https://models.example/v1',
            model: 'vision-model',
            mediaModels: { text: 'vision-model', image: 'image-maker' },
            modelCatalog: [
              { id: 'vision-model', name: 'Vision model', kind: 'text' },
              { id: 'image-maker', name: 'Image Maker', kind: 'image' }
            ],
            hasApiKey: false,
            screenFramesAllowed: false
          }
        ]
      })),
      testRemoteVisionServer: vi.fn(),
      setRemoteVisionServer: vi.fn(),
      removeRemoteVisionServer: vi.fn()
    }

    render(<RemoteVisionSettingsTab />)

    expect(await screen.findByText('1 saved · Models example active')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Saved servers/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Server/ })).toBeTruthy()
    expect(screen.getByText('Models example · Vision model')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Other models/ })).toBeTruthy()
    expect(screen.getByText('Image: Image Maker · Video: none · Transcription: none · Voice: none')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'image model' })).toBeNull()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /^Other models/ }))
    expect(
      (screen.getByRole('combobox', { name: 'image model' }) as HTMLInputElement).value
    ).toContain('Image Maker')
    // Every server offers the same list of kinds, Video included.
    expect(screen.getByRole('combobox', { name: 'video model' })).toBeTruthy()
  })

  it('fills in a cloud service in one click, so the key is all that is left', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getRemoteVisionServer: vi.fn(async () => null),
      testRemoteVisionServer: vi.fn(),
      setRemoteVisionServer: vi.fn(),
      removeRemoteVisionServer: vi.fn()
    }
    render(<RemoteVisionSettingsTab />)
    const service = await screen.findByRole('button', { name: 'OpenRouter' })
    fireEvent.click(service)
    expect(service.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByDisplayValue('https://openrouter.ai/api/v1')).toBeTruthy()
    expect(screen.getByLabelText('API key')).toBeTruthy()
  })

  it('keeps local models active while no remote server is saved', async () => {
    const setRemoteVisionServer = vi.fn()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getRemoteVisionServer: vi.fn(async () => ({
        provider: 'local',
        endpoint: '',
        model: '',
        hasApiKey: false,
        activeServerId: null,
        servers: []
      })),
      testRemoteVisionServer: vi.fn(),
      setRemoteVisionServer,
      removeRemoteVisionServer: vi.fn()
    }

    render(<RemoteVisionSettingsTab />)

    expect(await screen.findByText('Local model is active.')).toBeTruthy()
    expect(screen.getByPlaceholderText('https://models.example')).toBeTruthy()
    // An empty form saves nothing: the local model stays active.
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Enter a server name first.')).toBeTruthy()
    expect(setRemoteVisionServer).not.toHaveBeenCalled()
  })
})
