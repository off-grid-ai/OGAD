// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { ModelPicker } from '../ModelPicker'
import { withTaskRoles } from './harness/task-roles'

afterEach(() => cleanup())

describe('<ModelPicker/> use model details', () => {
  it('shows separate Computer Use and Web Use model strategies', async () => {
    window.api = {
      getModelCatalog: async () => ({ models: [] }),
      getInstalledModels: async () => [],
      getActiveModel: async () => null,
      getActiveModalities: async () => ({}),
      getActiveModelIds: async () => [],
      getComputerUseActiveModels: async () => ({
        strategy: 'text_plus_specialist',
        strategyLabel: 'Reasoning + Specialist',
        models: [
          {
            role: 'reasoner',
            modelId: 'local/qwen',
            modelName: 'Qwen 3.5 9B',
            remote: false
          },
          {
            role: 'grounding_specialist',
            modelId: 'local/grounder',
            modelName: 'UI Grounder',
            remote: false
          }
        ]
      }),
      getWebUseActiveModels: async () => ({
        strategy: 'same_as_chat',
        strategyLabel: 'Same as Chat',
        models: [
          {
            role: 'reasoner',
            modelId: 'remote/chat',
            modelName: 'Remote Chat Model',
            remote: true
          }
        ]
      })
    } as unknown as Window['api']

    withTaskRoles((window as unknown as { api: Record<string, unknown> }).api)

    render(<ModelPicker onClose={() => undefined} />)

    const computerUse = await screen.findByRole('region', { name: 'Computer Use' })
    expect(computerUse.textContent).toContain('Reasoning + Specialist')
    // The reasoner is the Text model, listed with Text: only task models here.
    expect(computerUse.textContent).not.toContain('Qwen 3.5 9B')
    // The specialist is chosen in its slot's dropdown: the field shows its name.
    expect(await within(computerUse).findByDisplayValue('UI Grounder')).toBeTruthy()

    const webUse = screen.getByRole('region', { name: 'Web Use' })
    expect(webUse.textContent).toContain('Same as Chat')
    expect(webUse.textContent).toContain('Web Use uses the Chat model.')

    // The panel follows the Models screen's tabs: Text, Image, Tasks, Voice, Transcription.
    const order = [
      'Text & Vision',
      'Image',
      'Web Use',
      'Computer Use',
      'Voice',
      'Transcription'
    ].map((name) => screen.getByRole('region', { name }))
    for (let i = 1; i < order.length; i++) {
      expect(
        order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    }
  })
})
