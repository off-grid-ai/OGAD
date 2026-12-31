// @vitest-environment jsdom
//
// The model list and page say what a model is good for, and the list keeps the order someone asks for.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const GB = 1_000_000_000
const model = (
  id: string,
  name: string,
  params: number,
  sizeBytes: number,
  tags: string[] = []
): Record<string, unknown> => ({
  id,
  name,
  kind: 'vision',
  org: id.split('/')[0],
  params,
  tags,
  files: [{ name: `${name}.gguf`, url: `https://huggingface.co/${id}`, sizeBytes }]
})
;(window as unknown as { api: unknown }).api = {
  systemHealth: async () => ({ ramGb: 32 }),
  getModelCatalog: async () => ({
    kinds: ['text'],
    models: [
      model('unsloth/Qwen3.5-4B-GGUF', 'Qwen 3.5 4B', 4, 3 * GB),
      model('unsloth/Qwen3.5-0.8B-GGUF', 'Qwen 3.5 0.8B', 0.8, 0.7 * GB),
      // Tagged Fast, which leads the list only while nobody has asked for an order.
      model('someone/mystery-GGUF', 'Mystery', 2, 2 * GB, ['Fast'])
    ]
  }),
  getInstalledModels: async () => [],
  getActiveModelIds: async () => [],
  getModelVisionStatus: async () => ({}),
  getModelFiles: async () => [],
  onModelProgress: () => () => {},
  searchModels: async () => [],
  downloadModel: vi.fn(async () => ({ success: true }))
}

afterEach(cleanup)

const open = async (): Promise<ReturnType<typeof userEvent.setup>> => {
  const { ModelsScreen } = await import('../ModelsScreen')
  render(<ModelsScreen />)
  await screen.findByText('Mystery')
  return userEvent.setup()
}
const names = (): string[] =>
  screen
    .getAllByRole('listitem')
    .map((card) => /Qwen 3\.5 4B|Qwen 3\.5 0\.8B|Mystery/.exec(card.textContent ?? '')?.[0] ?? '')

describe('<ModelsScreen/> in plain words', () => {
  it.each([['Smaller first', ['Qwen 3.5 0.8B', 'Mystery', 'Qwen 3.5 4B']]])(
    'puts the %s first when asked',
    async (order, expected) => {
      const user = await open()
      await user.click(screen.getByRole('combobox', { name: 'Sort' }))
      await user.click(await screen.findByRole('option', { name: order }))
      await waitFor(() => expect(names()).toEqual(expected))
    }
  )

  it('opens on the smartest that runs well here, whatever a model is tagged', async () => {
    await open()
    await waitFor(() => expect(names()[0]).toBe('Qwen 3.5 4B'))
    expect(names().indexOf('Qwen 3.5 0.8B')).toBeGreaterThan(0)
  })

  it('says a small model is small, opens the smarter one, and claims nothing for one we do not know', async () => {
    const user = await open()
    const details = async (name: string): Promise<HTMLElement> => {
      const card = screen.getAllByRole('listitem').find((item) => item.textContent?.includes(name))!
      await user.click(within(card).getByRole('button', { name: 'Details' }))
      return screen.findByRole('dialog', { name: `${name} details` })
    }
    const small = await details('Qwen 3.5 0.8B')
    expect(small.textContent).toMatch(/very small model.*often gets things wrong/i)
    await user.click(within(small).getByRole('button', { name: /smarter one.*Qwen 3\.5 4B/i }))
    const best = await screen.findByRole('dialog', { name: 'Qwen 3.5 4B details' })
    expect(best.textContent).toMatch(/good for emails/i)
    expect(best.textContent).not.toMatch(/very small model/i)
    cleanup()
    await open()
    expect((await details('Mystery')).textContent).not.toMatch(/Good for|smarter one/)
  })
})
