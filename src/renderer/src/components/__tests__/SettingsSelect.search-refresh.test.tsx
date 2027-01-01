// @vitest-environment jsdom
// The model panels rebuild their options on every refresh. Words typed in the search, and the list
// they narrowed, stay through that; a real change of the choice or of its name still shows.

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SettingsSelect, type SettingsSelectOption } from '../SettingsSelect'

afterEach(cleanup)

type Props = { value?: string; names?: Partial<Record<string, string>> }

/** Equal options, built anew on each call as a refresh does. */
function picker({ value = 'lfm', names = {} }: Props = {}): React.JSX.Element {
  const option = (id: string, label: string): SettingsSelectOption<string> => ({
    value: id,
    label: names[id] ?? label,
    meta: <span>on disk</span>
  })
  return (
    <SettingsSelect
      id="model"
      label="Text model"
      value={value}
      searchable
      options={[option('lfm', 'LFM3 1.7B'), option('qwen', 'Qwen 3.5'), option('vl', 'LFM3 VL 2B')]}
      onValueChange={() => {}}
    />
  )
}

const box = (): HTMLInputElement => screen.getByRole('combobox', { name: 'Text model' })
const listed = (): (string | null)[] =>
  screen.queryAllByRole('option').map((option) => option.textContent)

describe('<SettingsSelect searchable/> while its options refresh', () => {
  it('keeps the typed words and the narrowed list', async () => {
    const user = userEvent.setup()
    const { rerender } = render(picker())
    await user.click(box())
    await user.tripleClick(box())
    await user.keyboard('qwen')
    expect(box().value).toBe('qwen')
    expect(listed()).toEqual(['Qwen 3.5on disk'])

    rerender(picker())
    rerender(picker())

    expect(box().value).toBe('qwen')
    expect(listed()).toEqual(['Qwen 3.5on disk'])
  })

  it('keeps an emptied search empty, with every option listed', async () => {
    const user = userEvent.setup()
    const { rerender } = render(picker())
    await user.click(box())
    await user.clear(box())

    rerender(picker())

    expect(box().value).toBe('')
    expect(listed()).toHaveLength(3)
  })

  it('shows a model that was chosen somewhere else', () => {
    const { rerender } = render(picker())
    expect(box().value).toBe('LFM3 1.7B')

    rerender(picker({ value: 'qwen' }))

    expect(box().value).toBe('Qwen 3.5')
  })

  it('shows a new name of the chosen model, in the box and in the list', async () => {
    const { rerender } = render(picker())

    rerender(picker({ names: { lfm: 'LFM3 Small' } }))

    expect(box().value).toBe('LFM3 Small')
    await userEvent.setup().click(box())
    expect(listed()[0]).toBe('LFM3 Smallon disk')
  })

  it('finds a model by its new name', async () => {
    const user = userEvent.setup()
    const { rerender } = render(picker())
    rerender(picker({ names: { vl: 'Harbour' } }))
    await user.click(box())
    await user.tripleClick(box())
    await user.keyboard('harb')
    expect(listed()).toEqual(['Harbouron disk'])
  })

  it('goes back to the chosen name when the search is left without a pick', async () => {
    const user = userEvent.setup()
    render(picker())
    await user.click(box())
    await user.tripleClick(box())
    await user.keyboard('qwen')

    await user.keyboard('{Escape}')

    expect(box().value).toBe('LFM3 1.7B')
    await user.click(box())
    expect(await screen.findAllByRole('option')).toHaveLength(3)
  })

  it('shows a picked name, and the old one again when a refresh says it was not taken', async () => {
    const user = userEvent.setup()
    const { rerender } = render(picker())
    await user.click(box())
    await user.click(await screen.findByRole('option', { name: /Qwen 3.5/ }))
    expect(box().value).toBe('Qwen 3.5')

    rerender(picker())

    expect(box().value).toBe('LFM3 1.7B')
  })

  it('shows a first choice made somewhere else after the search was opened and left', async () => {
    const user = userEvent.setup()
    const { rerender } = render(picker({ value: '' }))
    await user.click(box())
    await user.keyboard('qwen')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(listed()).toEqual([]))
    expect(box().value).toBe('')

    rerender(picker({ value: 'vl' }))

    expect(box().value).toBe('LFM3 VL 2B')
  })

  it('shows the chosen name again when the box was emptied with its list closed and left', async () => {
    const user = userEvent.setup()
    render(picker())
    await user.tab()
    await user.keyboard('{Backspace>9/}')
    await user.keyboard('{Escape}')
    await user.click(document.body)

    await waitFor(() => expect(box().value).toBe('LFM3 1.7B'))
  })
})
