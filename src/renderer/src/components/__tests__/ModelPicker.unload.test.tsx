// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { ModelPicker } from '../ModelPicker'

function stubApi(): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(window as any).api = {
    getModelCatalog: async () => ({
      models: [
        {
          id: 'kokoro',
          name: 'Kokoro TTS 82M',
          kind: 'voice',
          files: [{ name: 'kokoro.onnx', role: 'primary' }]
        },
        {
          id: 'whisper',
          name: 'Whisper Tiny',
          kind: 'transcription',
          files: [{ name: 'whisper.bin', role: 'primary' }]
        }
      ]
    }),
    getInstalledModels: async () => ['kokoro', 'whisper'],
    getActiveModel: async () => null,
    getActiveModalities: async () => ({ speech: 'kokoro.onnx', transcription: 'whisper.bin' }),
    unloadRuntime: async () => true
  }
}

describe('ModelPicker unload — per modality, independent', () => {
  beforeEach(stubApi)
  afterEach(() => {
    cleanup()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window as any).api = undefined
  })

  it('keeps each modality unloaded independently (unloading one does not reset another)', async () => {
    render(<ModelPicker onClose={() => {}} />)
    // Each slot is one dropdown: the chosen model is its field's value.
    await screen.findByDisplayValue('Kokoro TTS 82M')
    await screen.findByDisplayValue('Whisper Tiny')

    // Two active modalities → two Unload buttons, nothing unloaded yet.
    expect(screen.getAllByRole('button', { name: 'Unload' })).toHaveLength(2)
    expect(screen.queryAllByText('Unloaded')).toHaveLength(0)

    // Unload voice → exactly one modality is now Unloaded.
    fireEvent.click(screen.getAllByRole('button', { name: 'Unload' })[0]!)
    await waitFor(() => expect(screen.getAllByText('Unloaded')).toHaveLength(1))

    // Unload transcription → BOTH stay Unloaded (the bug: it reset voice to loaded).
    fireEvent.click(screen.getAllByRole('button', { name: 'Unload' })[1]!)
    await waitFor(() => expect(screen.getAllByText('Unloaded')).toHaveLength(2))
  })
})
