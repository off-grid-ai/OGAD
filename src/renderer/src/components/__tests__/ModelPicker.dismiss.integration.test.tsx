// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ModelPicker } from '../ModelPicker'
import { withTaskRoles } from './harness/task-roles'
import { OPEN_MODEL_SETTINGS_PANEL_EVENT } from '@renderer/lib/model-settings-panel'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderPicker(onClose = vi.fn()): ReturnType<typeof vi.fn> {
  ;(window as unknown as { api: Record<string, unknown> }).api = {
    getModelCatalog: vi.fn().mockResolvedValue({
      models: [
        {
          id: 'local/qwen',
          name: 'Qwen 3.5 2B',
          kind: 'text',
          files: [{ name: 'qwen.gguf', role: 'primary' }]
        }
      ]
    }),
    getInstalledModels: vi.fn().mockResolvedValue(['local/qwen', 'local/ui-tars']),
    getActiveModel: vi.fn().mockResolvedValue(null),
    getActiveModalities: vi.fn().mockResolvedValue({}),
    getActiveModelIds: vi.fn().mockResolvedValue([]),
    getComputerUseActiveModels: vi.fn().mockResolvedValue({
      strategy: 'text_plus_specialist',
      strategyLabel: 'Text + Specialist',
      models: [
        {
          role: 'reasoner',
          modelId: 'remote/reasoner',
          modelName: 'Qwen Reasoner',
          remote: true
        },
        {
          role: 'grounding_specialist',
          modelId: 'local/ui-tars',
          modelName: 'UI-TARS 1.5 7B',
          remote: false
        }
      ]
    })
  }
  withTaskRoles((window as unknown as { api: Record<string, unknown> }).api)
  render(<ModelPicker onClose={onClose} />)
  return onClose
}

function renderPickerWithRemote(): ReturnType<typeof vi.fn> {
  // The bridge remembers the selection, as main does.
  let activeIds: string[] = []
  const activateModel = vi.fn(async (id: string) => {
    activeIds = [id]
    return { success: true }
  })
  ;(window as unknown as { api: Record<string, unknown> }).api = {
    getModelCatalog: vi.fn().mockResolvedValue({
      models: [
        {
          id: 'remote-vision:home:google%2Fgemma-4',
          name: 'google/gemma-4',
          kind: 'vision',
          files: [],
          remoteServerId: 'home'
        }
      ]
    }),
    getInstalledModels: vi.fn().mockResolvedValue(['remote-vision:home:google%2Fgemma-4']),
    getActiveModel: vi.fn().mockResolvedValue(null),
    getActiveModalities: vi.fn().mockResolvedValue({}),
    getActiveModelIds: vi.fn(async () => activeIds),
    getComputerUseActiveModels: vi.fn().mockResolvedValue({
      strategy: 'same_as_chat',
      strategyLabel: 'Same as Chat',
      models: []
    }),
    activateModel
  }
  withTaskRoles((window as unknown as { api: Record<string, unknown> }).api)
  render(<ModelPicker onClose={vi.fn()} />)
  return activateModel
}

describe('<ModelPicker/> dismissal', () => {
  it('describes local and remote text models as one active model selection', async () => {
    renderPicker()
    expect(
      await screen.findByText(
        'Your selected Text & Vision model handles chat and supported vision work. Image, Video, Voice, Transcription, and Search use their selected models.'
      )
    ).toBeTruthy()
    expect(screen.queryByText(/swaps the chat model/i)).toBeNull()
    const computerUse = screen.getByRole('region', { name: 'Computer Use' })
    expect(computerUse.textContent).toContain('Text + Specialist')
    // The reasoner is the Text model, listed with Text: only task models here.
    expect(computerUse.textContent).not.toContain('Qwen Reasoner')
    expect(computerUse.textContent).toContain('Grounding specialist')
    // The chosen model is the slot's dropdown field: its value, not its text.
    expect(within(computerUse).getByDisplayValue('UI-TARS 1.5 7B')).toBeTruthy()
    expect(computerUse.textContent).toContain('On device')
  })

  it('shows the catalog name for a transferred grounding specialist', async () => {
    const packageId =
      'model-package-v1:06433bf5529bd5ad660b4b4d516f425de0b6fb599dc282742cefe1bc9686945b7'
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getModelCatalog: async () => ({
        models: [{ id: packageId, name: 'UI-Mate 9B', kind: 'computer_use' }]
      }),
      getInstalledModels: async () => [packageId],
      getActiveModel: async () => null,
      getActiveModalities: async () => ({ computer_use: packageId }),
      getActiveModelIds: async () => [],
      getComputerUseActiveModels: async () => ({
        strategy: 'separate_specialist',
        strategyLabel: 'Specialist',
        models: [
          {
            role: 'grounding_specialist',
            modelId: packageId,
            modelName: 'UI-Mate 9B',
            remote: false
          }
        ]
      }),
      getWebUseActiveModels: async () => null
    }

    withTaskRoles((window as unknown as { api: Record<string, unknown> }).api)

    render(<ModelPicker onClose={() => {}} />)

    // The slot is one dropdown: the chosen model shows by name in its field, never its package id.
    const slot = await screen.findByRole('region', { name: 'Computer Use Grounding specialist' })
    expect(await within(slot).findByDisplayValue('UI-Mate 9B')).toBeTruthy()
    expect(slot.textContent).not.toContain('model-package-v1:')
  })

  it('shows and activates a saved remote model through the shared model seam', async () => {
    const user = userEvent.setup()
    const activateModel = renderPickerWithRemote()
    const slot = (): HTMLElement => screen.getByRole('region', { name: 'Text & Vision' })
    const field = (): HTMLInputElement =>
      within(slot()).getByRole('combobox', { name: 'Text & Vision model' })
    // Nothing chosen yet: the field is empty and offers the search.
    await waitFor(() => expect(field().value).toBe(''))
    await user.click(screen.getByRole('combobox', { name: 'Text & Vision model' }))
    // The row now also carries capability icons, so match the model by name within the option.
    await user.click(await screen.findByRole('option', { name: /google\/gemma-4 · Remote/ }))
    await waitFor(() =>
      expect(activateModel).toHaveBeenCalledWith(
        'remote-vision:home:google%2Fgemma-4',
        undefined,
        'model_picker'
      )
    )
    await waitFor(() => expect(field().value).toContain('google/gemma-4'))
    // Remote reads as a cloud icon on the slot's heading line; its accessible name says "Remote".
    expect(within(slot()).getByLabelText('Remote')).toBeTruthy()
  })

  it('offers a remote voice model and activates it through the shared model seam', async () => {
    const voiceId = 'remote-vision:home:google%2Flyria-3-pro-preview'
    const activateModel = vi.fn().mockResolvedValue({ success: true })
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getModelCatalog: vi.fn().mockResolvedValue({
        models: [
          {
            id: voiceId,
            name: 'Google: Lyria 3 Pro Preview',
            kind: 'speech',
            files: [],
            remoteServerId: 'home'
          }
        ]
      }),
      getInstalledModels: vi.fn().mockResolvedValue([voiceId]),
      getActiveModel: vi.fn().mockResolvedValue(null),
      getActiveModalities: vi.fn().mockResolvedValue({}),
      getActiveModelIds: vi.fn().mockResolvedValue([]),
      getComputerUseActiveModels: vi.fn().mockResolvedValue(null),
      activateModel
    }

    withTaskRoles((window as unknown as { api: Record<string, unknown> }).api)

    const user = userEvent.setup()
    render(<ModelPicker onClose={vi.fn()} />)
    await user.click(await screen.findByRole('combobox', { name: 'Voice model' }))
    await user.click(
      await screen.findByRole('option', { name: 'Google: Lyria 3 Pro Preview · Remote' })
    )
    await waitFor(() =>
      expect(activateModel).toHaveBeenCalledWith(voiceId, undefined, 'model_picker')
    )
  })

  it('closes on Escape', () => {
    const onClose = renderPicker()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes from the accessible icon control', () => {
    const onClose = renderPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes when the backdrop is clicked', () => {
    const onClose = renderPicker()
    fireEvent.click(screen.getByTestId('side-panel-backdrop'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes before opening model settings', () => {
    const sequence: string[] = []
    const onClose = vi.fn(() => sequence.push('close'))
    renderPicker(onClose)
    const opened: Array<{ tab?: string }> = []
    const onOpen = (event: Event): void => {
      sequence.push('open')
      opened.push((event as CustomEvent<{ tab?: string }>).detail)
    }
    window.addEventListener(OPEN_MODEL_SETTINGS_PANEL_EVENT, onOpen, { once: true })

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(opened).toEqual([{ tab: 'model' }])
    expect(sequence).toEqual(['close', 'open'])
  })

  it('does not close when the panel content is clicked', () => {
    const onClose = renderPicker()
    fireEvent.click(screen.getByRole('dialog', { name: 'Active models' }))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('moves focus into the panel, traps it, and restores the opener', async () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    renderPicker()
    const panel = screen.getByRole('dialog', { name: 'Active models' })

    const disabled = document.createElement('button')
    disabled.disabled = true
    disabled.tabIndex = 0
    panel.appendChild(disabled)

    await waitFor(() => expect(document.activeElement).toBe(panel))
    await screen.findByRole('combobox', { name: 'Text & Vision model' })
    const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>('button:not([disabled])'))
    const first = buttons[0]
    const last = buttons[buttons.length - 1]
    expect(first).toBeTruthy()
    expect(last).toBeTruthy()
    expect(first).not.toBe(last)
    expect(first).not.toBe(disabled)
    expect(last).not.toBe(disabled)

    last?.focus()
    fireEvent.keyDown(last as HTMLElement, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    first?.focus()
    fireEvent.keyDown(first as HTMLElement, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)

    cleanup()
    // The sheet hands focus back once its focus scope has unmounted, a tick after removal.
    await waitFor(() => expect(document.activeElement).toBe(opener))
    opener.remove()
  })
})
