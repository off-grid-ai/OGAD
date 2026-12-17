// @vitest-environment jsdom
/** Settings › Features without Pro: every feature on show, a star saves, and the menu hears about it. */
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FeaturesSettings } from '../FeaturesSettings'
import { PICKS_CHANGED_EVENT, PICKS_KEY, savePicks } from '../picks'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const saved = (): { groups: string[]; parts: string[] } =>
  JSON.parse(localStorage.getItem(PICKS_KEY) ?? 'null')
const starred = (id: string): string | null =>
  screen.getByTestId(`feature-star-${id}`).getAttribute('aria-pressed')

it('stars what was picked; a star saves and tells the menu', async () => {
  savePicks({ groups: ['chat'], parts: ['chat'] })
  const changed = vi.fn()
  window.addEventListener(PICKS_CHANGED_EVENT, changed)
  const user = userEvent.setup()
  render(<FeaturesSettings />)
  await user.click(screen.getByRole('button', { name: /^Features/ }))
  expect(starred('chat')).toBe('true')
  expect(starred('meetings')).toBe('false')
  // The switches are Pro's; without it there are only stars.
  expect(screen.queryAllByRole('switch')).toEqual([])

  await user.click(screen.getByTestId('feature-star-meetings'))
  expect(starred('meetings')).toBe('true')
  expect(saved()).toEqual({ groups: ['chat', 'meetings'], parts: ['chat', 'meetings'] })
  expect(changed).toHaveBeenCalled()

  // The last feature of a group out takes the group with it.
  await user.click(screen.getByTestId('feature-star-chat'))
  expect(saved()).toEqual({ groups: ['meetings'], parts: ['meetings'] })
  window.removeEventListener(PICKS_CHANGED_EVENT, changed)
})
