// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { CONSUMER_INDEX } from '@offgrid/models'
import { ConsumerIndex } from '../ConsumerIndex'

afterEach(() => {
  cleanup()
  delete (window as { api?: unknown }).api
})

it('opens the index in the browser, on a link that says nothing about the person', () => {
  const opened = vi.fn()
  ;(window as { api?: unknown }).api = { openExternal: opened }
  render(<ConsumerIndex />)
  expect(opened).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: new RegExp(CONSUMER_INDEX.title) }))
  expect(opened.mock.calls).toEqual([['https://caai.getoffgridai.co']])
})
