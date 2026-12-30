// @vitest-environment jsdom
//
// "Get faster answers" as a person meets it in the chat: only after an answer they waited for, one tap for the rest,
// and an honest word at the end. Only the preload boundary is faked, with the states main reports.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FasterAnswersLater } from '../FasterAnswersCard'
import { ChatBoundary, installBoundary, renderChat, send } from './harness/chat-boundary'
import type { FasterAnswersStatus } from '../../../../shared/faster-answers'

const SLOW = { decodeTokensPerSecond: 40, completionTokens: 400, totalSeconds: 10 }
const OFFER: FasterAnswersStatus = { phase: 'offer', downloadBytes: 381_456_064 }

function start(first: FasterAnswersStatus): {
  boundary: ChatBoundary
  bridge: Record<
    'status' | 'accept' | 'turnOn' | 'time' | 'close' | 'freeSpace',
    ReturnType<typeof vi.fn>
  >
  progress: (percent: number) => void
  track: ReturnType<typeof vi.fn>
} {
  const boundary = new ChatBoundary()
  const none = async (): Promise<FasterAnswersStatus> => ({ phase: 'none' })
  const bridge = {
    status: vi.fn(async () => first),
    accept: vi.fn(none),
    turnOn: vi.fn(async (): Promise<FasterAnswersStatus> => ({ phase: 'trying' })),
    time: vi.fn(async () => first),
    close: vi.fn(none),
    freeSpace: vi.fn(none)
  }
  let listener: ((data: { percent: number; status: string }) => void) | undefined
  const track = vi.fn()
  Object.assign(boundary.api, {
    fasterAnswers: bridge,
    analytics: { capture: track },
    onModelDownloadProgress: (callback: typeof listener) => {
      listener = callback
      return () => (listener = undefined)
    }
  })
  installBoundary(boundary)
  return {
    boundary,
    bridge,
    track,
    progress: (percent) => listener?.({ percent, status: 'downloading' })
  }
}

async function answer(
  boundary: ChatBoundary,
  index: number,
  metrics: object = SLOW
): Promise<void> {
  await send(`question ${index}`, userEvent.setup())
  await waitFor(() => expect(boundary.calls).toHaveLength(index + 1))
  boundary.emit(index, `answer ${index}`)
  boundary.resolve(index, `answer ${index}`, { metrics })
  expect(await screen.findByText(`answer ${index}`)).toBeTruthy()
}
const phase = (): string | null | undefined =>
  screen.queryByTestId('faster-answers')?.getAttribute('data-phase')
const actions = (track: ReturnType<typeof vi.fn>): string[] =>
  track.mock.calls
    .filter(([event]) => event === 'faster_answers')
    .map(([, properties]) => properties.action)

describe('<MemoryChat/> faster answers', () => {
  beforeEach(() => {
    ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('offers it only after the second answer the person waited for', async () => {
    const { boundary, bridge } = start(OFFER)
    renderChat({ conversationId: 'conversation-a' })
    await waitFor(() => expect(bridge.status).toHaveBeenCalled())
    expect(phase()).toBeUndefined()

    await answer(boundary, 0, { ...SLOW, completionTokens: 50, totalSeconds: 1 })
    expect(phase()).toBeUndefined()

    await answer(boundary, 1)
    expect(phase()).toBeUndefined()

    await answer(boundary, 2)
    await waitFor(() => expect(phase()).toBe('offer'))
    expect(screen.getByTestId('faster-answers').textContent).toContain('381 MB')
  })

  it('downloads while the chat stays usable, turns on after the answer being written, and says what changed', async () => {
    const { boundary, bridge, progress, track } = start(OFFER)
    let arrived!: (status: FasterAnswersStatus) => void
    bridge.accept.mockReturnValue(new Promise((resolve) => (arrived = resolve)))
    renderChat({ conversationId: 'conversation-a' })
    await answer(boundary, 0)
    await answer(boundary, 1, {
      decodeTokensPerSecond: 60,
      completionTokens: 600,
      totalSeconds: 10
    })
    await userEvent.click(await screen.findByTestId('faster-answers-action'))
    expect(bridge.accept).toHaveBeenCalledWith({ tokensPerSecond: 50, tokens: 1000, seconds: 20 })
    act(() => progress(42))
    await waitFor(() => expect(screen.getByTestId('faster-answers').textContent).toContain('42%'))

    // The next question is being answered when the download ends: the model must not load again under it.
    await send('question 2', userEvent.setup())
    await waitFor(() => expect(boundary.calls).toHaveLength(3))
    await act(async () => arrived({ phase: 'ready' }))
    expect(bridge.turnOn).not.toHaveBeenCalled()
    bridge.time.mockResolvedValue({ phase: 'ready' })
    boundary.emit(2, 'answer 2')
    boundary.resolve(2, 'answer 2', { metrics: SLOW })
    await waitFor(() => expect(phase()).toBe('trying'))
    expect(bridge.turnOn).toHaveBeenCalledTimes(1)

    bridge.time.mockResolvedValue({ phase: 'faster', percent: 15 })
    await answer(boundary, 3, { ...SLOW, decodeTokensPerSecond: 57.6 })
    await waitFor(() => expect(phase()).toBe('faster'))
    expect(screen.getByTestId('faster-answers').textContent).toContain('15%')
    expect(actions(track)).toEqual(['shown', 'accepted', 'finished', 'faster'])
  })

  it('says so when it was not faster, and deletes the file only when asked', async () => {
    const { bridge, track } = start({ phase: 'not_faster', spaceBytes: 381_456_064 })
    renderChat({ conversationId: 'conversation-a' })
    await waitFor(() => expect(phase()).toBe('not_faster'))
    expect(bridge.freeSpace).not.toHaveBeenCalled()
    await userEvent.click(screen.getByTestId('faster-answers-action'))
    expect(bridge.freeSpace).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(phase()).toBeUndefined())
    expect(actions(track)).toEqual(['not_faster', 'space_freed'])
  })

  it('offers to carry on a download that stopped', async () => {
    const { bridge } = start({ phase: 'getting', downloadBytes: 381_456_064, active: false })
    bridge.accept.mockResolvedValue({ phase: 'ready' })
    renderChat({ conversationId: 'conversation-a' })
    await userEvent.click(await screen.findByTestId('faster-answers-action'))
    await waitFor(() => expect(phase()).toBe('trying'))
  })

  it('goes away on Not now', async () => {
    const { boundary, bridge, track } = start(OFFER)
    renderChat({ conversationId: 'conversation-a' })
    await answer(boundary, 0)
    await answer(boundary, 1)
    await userEvent.click(await screen.findByTestId('faster-answers-not-now'))
    await waitFor(() => expect(phase()).toBeUndefined())
    expect(bridge.close).toHaveBeenCalledTimes(1)
    expect(actions(track)).toEqual(['shown', 'not_now'])
  })

  it('can be taken up later from Settings, and the open chat turns it on', async () => {
    const { bridge } = start({ phase: 'none' })
    bridge.status.mockImplementation(async (again?: boolean) =>
      again ? { ...OFFER, downloadBytes: 0 } : { phase: 'none' }
    )
    renderChat({ conversationId: 'conversation-a' })
    render(<FasterAnswersLater />)
    bridge.accept.mockImplementation(async () => {
      bridge.status.mockResolvedValue({ phase: 'ready' })
      return { phase: 'ready' }
    })
    await userEvent.click(await screen.findByTestId('faster-answers-later-action'))
    await waitFor(() => expect(phase()).toBe('trying'))
    expect(bridge.accept).toHaveBeenCalledWith()
  })
})
