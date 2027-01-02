// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import { ChatBoundary, installBoundary, renderChat, send } from './harness/chat-boundary'

it('deletes only the selected queued message and keeps the composer draft', async () => {
  const boundary = new ChatBoundary()
  installBoundary(boundary)
  const user = userEvent.setup()
  renderChat({ conversationId: 'conversation-a' })

  await send('First question', user)
  await waitFor(() => expect(boundary.calls).toHaveLength(1))
  await send('Keep this question', user)
  await send('Delete this question', user)
  const composer = screen.getByPlaceholderText(/^ask /i)
  await user.type(composer, 'Unsent draft')

  const row = screen.getByRole('group', { name: 'Queued message 2' })
  await user.click(within(row).getByRole('button', { name: 'Delete queued message' }))

  await waitFor(() => expect(screen.queryByText('Delete this question')).toBeNull())
  expect(screen.getByText('Keep this question')).toBeTruthy()
  expect((composer as HTMLTextAreaElement).value).toBe('Unsent draft')
  await act(async () => boundary.resolve(0, 'First answer'))
  await waitFor(() => expect(boundary.calls).toHaveLength(2))
  expect(boundary.calls.map((call) => call.query)).toEqual(['First question', 'Keep this question'])
  await act(async () => boundary.resolve(1, 'Kept answer'))
  await screen.findByText('Kept answer')
  expect(screen.queryByRole('group', { name: /Queued message/ })).toBeNull()
})

it('sends a selected queued message first through Enter and keeps the other message queued', async () => {
  const boundary = new ChatBoundary()
  installBoundary(boundary)
  const user = userEvent.setup()
  renderChat({ conversationId: 'conversation-a' })

  await send('Current question', user)
  await waitFor(() => expect(boundary.calls).toHaveLength(1))
  await send('Later question', user)
  await send('Send this now', user)
  const composer = screen.getByPlaceholderText(/^ask /i)
  await user.type(composer, 'Unsent draft')

  const row = screen.getByRole('group', { name: 'Queued message 2' })
  within(row).getByRole('button', { name: 'Send queued message now' }).focus()
  await user.keyboard('{Enter}')

  await waitFor(() => expect(boundary.calls).toHaveLength(2))
  expect(boundary.calls[1]!.query).toBe('Send this now')
  expect((composer as HTMLTextAreaElement).value).toBe('Unsent draft')
  expect(screen.getByText('Later question')).toBeTruthy()
  await act(async () => boundary.resolve(1, 'Immediate answer'))
  await waitFor(() => expect(boundary.calls).toHaveLength(3))
  expect(boundary.calls[2]!.query).toBe('Later question')
  await act(async () => boundary.resolve(2, 'Later answer'))
  await screen.findByText('Later answer')
  expect(
    boundary.messages['conversation-a']!.filter(
      (message) => message.role === 'user' && message.content === 'Send this now'
    )
  ).toHaveLength(1)
})

it('keeps a question waiting for the first model when Chat is closed and opened again', async () => {
  const boundary = new ChatBoundary()
  installBoundary(boundary)
  // The model and the downloads are read from the main process: answers that arrive a moment later.
  const main = { status: 'downloading', carriesOn: false, active: null as string | null }
  const inventory = new Set<() => void>()
  const later = async <T,>(value: () => T): Promise<T> => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    return value()
  }
  Object.assign(window.api, {
    listDownloads: () =>
      later(() => [{ modelId: 'first-model', status: main.status, carriesOn: main.carriesOn }]),
    getModelCatalog: () =>
      later(() => ({ models: [{ id: 'first-model', name: 'First model', kind: 'text' }] })),
    getActiveModel: () => later(() => main.active),
    getActiveModelIds: () => later(() => (main.active ? [main.active] : [])),
    onModelInventoryChanged: (listener: () => void) => {
      inventory.add(listener)
      return () => inventory.delete(listener)
    }
  })
  const user = userEvent.setup()
  const chat = renderChat({ conversationId: 'conversation-a' })
  await screen.findByRole('button', { name: 'Getting a model' })
  await send('Asked while it downloads', user)
  await screen.findByRole('group', { name: 'Queued message 1' })

  const openAgain = async (open: ReturnType<typeof renderChat>): Promise<typeof open> => {
    open.unmount()
    const next = renderChat({ conversationId: 'conversation-a' })
    await screen.findByRole('button', { name: 'Getting a model' })
    await act(async () => void (await later(() => null)))
    expect(boundary.calls).toHaveLength(0)
    expect(screen.getByRole('group', { name: 'Queued message 1' })).toBeTruthy()
    return next
  }
  const reopened = await openAgain(chat)
  // The app was closed too: the download stopped there, and it carries on a moment after the start.
  Object.assign(main, { status: 'failed', carriesOn: true })
  await openAgain(reopened)

  Object.assign(main, { status: 'completed', carriesOn: false })
  main.active = 'first-model'
  await act(async () => inventory.forEach((changed) => changed()))
  await waitFor(() => expect(boundary.calls).toHaveLength(1))
  expect(boundary.calls[0]!.query).toBe('Asked while it downloads')
})

it('sends a waiting question although the running replies could not be read', async () => {
  const boundary = new ChatBoundary()
  installBoundary(boundary)
  const user = userEvent.setup()
  const chat = renderChat({ conversationId: 'conversation-a' })
  await send('First question', user)
  await waitFor(() => expect(boundary.calls).toHaveLength(1))
  await send('Waiting question', user)
  await screen.findByRole('group', { name: 'Queued message 1' })

  // The screen closes, the first reply ends meanwhile, and the next read of running replies fails.
  chat.unmount()
  await act(async () => boundary.resolve(0, 'First answer'))
  boundary.calls.length = 0
  boundary.api.getActiveRagStreams.mockRejectedValueOnce(new Error('not readable'))
  renderChat({ conversationId: 'conversation-a' })

  await waitFor(() =>
    expect(boundary.calls.map((call) => call.query)).toEqual(['Waiting question'])
  )
})

it('keeps a reply that quitting ended before its first word as stopped, without words of its own', async () => {
  const boundary = new ChatBoundary()
  installBoundary(boundary)
  const user = userEvent.setup()
  const chat = renderChat({ conversationId: 'conversation-a' })
  const before = boundary.messages['conversation-a']?.length ?? 0
  await send('Asked just before quitting', user)
  await waitFor(() => expect(boundary.calls).toHaveLength(1))
  // The result may arrive before the stream's own 'done', so it says by itself that the reply was stopped.
  const { streamId } = boundary.calls[0]!
  await act(async () =>
    boundary.calls[0]!.turn.resolve({ answer: '', toolCalls: [], stopped: true })
  )
  await act(async () => boundary.emitStream({ streamId, type: 'done', stopped: true }))
  await waitFor(() => expect(boundary.messages['conversation-a']).toHaveLength(before + 2))
  expect(boundary.messages['conversation-a']!.at(-1)).toMatchObject({
    role: 'assistant',
    content: '',
    context: { status: 'cancelled' }
  })

  chat.unmount()
  renderChat({ conversationId: 'conversation-a' })
  await screen.findByText('Asked just before quitting')
  expect(screen.queryByText(/not loaded|No response returned/)).toBeNull()
  // Asked again from the reply's own menu, as after Stop.
  fireEvent.pointerDown(screen.getAllByRole('button', { name: 'Message actions' }).at(-1)!, {
    button: 0,
    ctrlKey: false
  })
  expect(await screen.findByRole('menuitem', { name: 'Regenerate' })).toBeTruthy()
})

it('keeps the words on screen when quitting ends a reply with an error', async () => {
  const boundary = new ChatBoundary()
  installBoundary(boundary)
  const user = userEvent.setup()
  renderChat({ conversationId: 'conversation-a' })
  await send('A long question', user)
  await waitFor(() => expect(boundary.calls).toHaveLength(1))
  const { streamId } = boundary.calls[0]!
  await act(async () => boundary.emitStream({ streamId, type: 'content', text: 'The first half' }))
  await act(async () => boundary.calls[0]!.turn.resolve({ stopped: true }))
  await waitFor(() =>
    expect(boundary.messages['conversation-a']!.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'The first half',
      context: { status: 'cancelled' }
    })
  )
})
