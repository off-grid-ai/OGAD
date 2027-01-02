// @vitest-environment jsdom
//
// RELEASE_TEST_CHECKLIST #36-#42, #47-#48 - chat lifecycle integration coverage.
//
// These tests mount the real MemoryChat and drive its real composer, queue, stop,
// conversation switching, project selection, stream routing, and persistence paths.
// Electron IPC and the local model runtime cannot run in jsdom, so one stateful preload
// boundary stands in for them. No Off Grid AI component, hook, store, or orchestration code
// is mocked.

import { ThinkingReader } from 'ogai-e'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryChat } from '../MemoryChat'
import { TooltipProvider } from '../ui/tooltip'
import { resetTaskSessionStoreForTests } from '../../lib/task-session-store'
import { clearRegisteredSlots } from '../../bootstrap/slotRegistry'
import { ChatBoundary, installBoundary, renderChat, send } from './harness/chat-boundary'

// A menu that just closed animates out; until it is gone it holds focus and the transcript is inert.
async function menuGone(): Promise<void> {
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
}

async function openActionsFor(text: string): Promise<void> {
  await menuGone()
  const row = screen.getByText(text).closest('[data-testid^="chat-message-"]') as HTMLElement
  fireEvent.pointerDown(await within(row).findByRole('button', { name: 'Message actions' }), {
    button: 0,
    ctrlKey: false
  })
}

// The work timeline's own thinking row: titled "Thinking" while the model thinks, then "Reasoning".
function thinkingRowsTitled(title: string): HTMLElement[] {
  const timeline = screen.queryByRole('list', { name: 'Thinking and tool calls' })
  return timeline ? within(timeline).queryAllByText(title) : []
}

// The version counter animates each number in its own span, so "2/2" is the counter's whole text.
function versionIs(label: string): (content: string, element: Element | null) => boolean {
  return (_content, element) =>
    element?.textContent === label &&
    !Array.from(element.children).some((child) => child.textContent === label)
}

/** Every saved answer of conversation-a, every version, in storage order. */
function savedAnswers(boundary: ChatBoundary): string[] {
  return boundary.messages['conversation-a']!.filter((message) => message.role === 'assistant').map(
    (message) => message.content
  )
}

/** The answers conversation-a reads with: the chosen version of each. */
async function shownAnswers(boundary: ChatBoundary): Promise<string[]> {
  return (await boundary.api.getRagMessages('conversation-a'))
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content)
}

describe('<MemoryChat/> - chat lifecycle integration (#36-#42, #47-#48)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback): number => {
      callback(0)
      return 1
    }
    resetTaskSessionStoreForTests()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    clearRegisteredSlots()
  })

  it('routes Project, No memory, and All memory turns through tool chat', async () => {
    const boundary = new ChatBoundary()
    boundary.api.isPro = true
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Find the project plan', user)
    await waitFor(() => expect(boundary.toolQueries).toHaveLength(1))
    expect(boundary.toolQueries[0]!.options).toMatchObject({
      projectId: 'project-alpha',
      allMemory: false
    })
    boundary.resolve(0, 'Project answer')
    await screen.findByText('Project answer')

    const scopeButton = screen.getByTitle(/choose what this chat can draw on/i)
    scopeButton.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: /no memory/i }))
    await send('Answer from general knowledge', user)
    await waitFor(() => expect(boundary.toolQueries).toHaveLength(2))
    expect(boundary.toolQueries[1]!.options).toMatchObject({ allMemory: false })
    expect(boundary.toolQueries[1]!.options.projectId).toBeUndefined()
    boundary.resolve(1, 'General answer')
    await screen.findByText('General answer')

    scopeButton.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: /all memory/i }))
    await send('Find a past discussion', user)
    await waitFor(() => expect(boundary.toolQueries).toHaveLength(3))
    expect(boundary.toolQueries[2]!.options).toMatchObject({ allMemory: true })
    boundary.resolve(2, 'Memory answer')
    expect(boundary.api.ragChat).not.toHaveBeenCalled()
  })

  it('shows synced and local turns in the order returned by chat storage', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      {
        id: 'phone-question',
        role: 'user',
        content: 'Phone question',
        created_at: '2026-09-13T15:19:00.000Z'
      },
      {
        id: 'phone-reply',
        role: 'assistant',
        content: 'Hi',
        created_at: '2026-09-13T15:19:01.000Z'
      },
      {
        id: 'mac-question',
        role: 'user',
        content: 'Mac question',
        created_at: '2026-09-13 15:20:00'
      },
      { id: 'mac-reply', role: 'assistant', content: 'Ready', created_at: '2026-09-13 15:20:01' }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-a' })

    const labels = ['Phone question', 'Hi', 'Mac question', 'Ready']
    await screen.findByText('Ready')
    const rows = labels.map((label) =>
      screen.getByText(label).closest('[data-testid^="chat-message-"]')
    )
    expect(rows.every(Boolean)).toBe(true)
    for (let index = 1; index < rows.length; index++) {
      expect(rows[index - 1]!.compareDocumentPosition(rows[index]!)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      )
    }
  })

  // Documents never ride in history: every turn rebuilds the chat's documents (pasted text included)
  // from the saved attachments in the main process, so history keeps only the marker.
  it('sends a follow-up with the saved pasted attachment marked in history, not pasted into it', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      {
        id: 'pasted-brief',
        role: 'user',
        content: '(1 attachment)',
        context: {
          attachments: [
            { name: 'Pasted text', kind: 'pasted', text: 'Find nearby beef ribs under $100' }
          ]
        }
      },
      { id: 'previous-reply', role: 'assistant', content: 'What is your starting address?' }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-a' })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: /Pasted text/i }))
    expect(screen.getByRole('dialog', { name: 'Pasted text' })).toBeTruthy()
    expect(screen.getByTestId('side-panel-layer')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Close' }))

    await send('670 Gateway Blvd, South San Francisco, CA 94080', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    const history = vi.mocked(boundary.api.toolChat).mock.calls[0]?.[1] as
      { content: string }[] | undefined
    expect(history?.[0]?.content).toContain('[Attached: Pasted text]')
    expect(history?.[0]?.content).toContain('(1 attachment)')
    expect(history?.[0]?.content).not.toContain('Find nearby beef ribs under $100')
  })

  it('opens a task follow-up as a confirmed draft in its owning conversation', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)

    renderChat({
      conversationId: 'conversation-a',
      draftPrompt: 'Continue from the completed browser task'
    })

    const composer = await screen.findByPlaceholderText('Ask about “Project Alpha”…')
    expect((composer as HTMLTextAreaElement).value).toBe('Continue from the completed browser task')
    expect(document.activeElement).toBe(composer)
    expect(boundary.calls).toHaveLength(0)
  })

  it('routes new Chat input to the live task without starting a memory turn', async () => {
    const boundary = new ChatBoundary()
    boundary.listTasks.mockResolvedValue([
      {
        taskId: 'web-live-guidance',
        journeyId: 'conversation-a',
        kind: 'web_use',
        title: 'Find a flight',
        status: 'running',
        steps: [],
        startedAt: 1,
        updatedAt: 2
      }
    ])
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Use a one-way flight', user)

    await waitFor(() =>
      expect(boundary.guideTask).toHaveBeenCalledWith('web-live-guidance', {
        text: 'Use a one-way flight',
        attachments: []
      })
    )
    expect(boundary.calls).toHaveLength(0)
    await waitFor(() =>
      expect(boundary.addRagMessage).toHaveBeenCalledWith(
        'conversation-a',
        'user',
        'Use a one-way flight',
        expect.objectContaining({
          taskGuidance: expect.objectContaining({ taskId: 'web-live-guidance' })
        })
      )
    )
    expect(await screen.findByText('Task guidance')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Resend' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    await openActionsFor('Use a one-way flight')
    expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeTruthy()
  })

  it('shows a live Web Use as one clickable sibling tool row in its originating Chat', async () => {
    const boundary = new ChatBoundary()
    boundary.api.isPro = true
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Find a one-way flight to Pune' }
    ]
    boundary.conversations[0]!.message_count = 1
    installBoundary(boundary)
    const user = userEvent.setup()
    const view = renderChat({ conversationId: 'conversation-a' })
    await screen.findByPlaceholderText('Ask about “Project Alpha”…')
    await waitFor(() => expect(boundary.api.tasks.onChanged).toHaveBeenCalled())
    await send('Find the available flights', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))

    boundary.emitToolStep(0, 'web_search')
    boundary.emitToolResult(0, 'web_search', 'Search results are ready.')
    boundary.emitToolStep(0, 'web_use')
    expect(await screen.findByRole('button', { name: 'Searched the web, complete' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Web Use, running' })).toBeTruthy()
    const timeline = screen.getByRole('list', { name: 'Thinking and tool calls' })
    const working = screen.getByRole('status', { name: 'Working' })
    expect(timeline.contains(working)).toBe(false)
    expect(timeline.compareDocumentPosition(working) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

    act(() => {
      boundary.emitTask({
        taskId: 'web-chat-reasoning',
        journeyId: 'conversation-a',
        kind: 'web_use',
        title: 'Find a flight',
        status: 'running',
        steps: [],
        currentAction: 'Reviewing the flight form',
        currentReasoning: 'The origin field is visible and empty.',
        reasoningLive: true,
        currentStep: 1,
        startedAt: 1,
        updatedAt: 2
      })
    })

    expect(await screen.findByText('Reviewing the flight form')).toBeTruthy()
    expect(screen.queryByText('The origin field is visible and empty.')).toBeNull()
    expect(screen.queryByTestId('task-live-activity')).toBeNull()

    act(() => {
      boundary.emitTask({
        taskId: 'web-chat-reasoning',
        journeyId: 'conversation-a',
        kind: 'web_use',
        title: 'Find a flight',
        status: 'running',
        steps: [],
        currentAction: 'Checking the flight form',
        currentReasoning: 'The origin field is visible and empty.',
        reasoningLive: false,
        currentStep: 1,
        startedAt: 1,
        updatedAt: 3
      })
    })
    expect(await screen.findByText('Checking the flight form')).toBeTruthy()

    view.rerender(
      <TooltipProvider>
        <MemoryChat openTarget={{ conversationId: 'conversation-b' }} />
      </TooltipProvider>
    )
    expect(await screen.findByText('Conversation B baseline')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Web Use, running' })).toBeNull()
    expect(screen.queryByText('The origin field is visible and empty.')).toBeNull()
  })

  it('shows a completed task result written to the originating Chat', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-a' })
    await screen.findByPlaceholderText('Ask about “Project Alpha”…')

    boundary.messages['conversation-a']!.push({
      id: 'task-result-message',
      role: 'assistant',
      content: 'The cheapest one-way SFO to Pune flight for September 1, 2026 is $503.',
      context: { taskResult: { taskId: 'web-complete' } },
      created_at: '2026-01-01 09:01:00'
    })
    await act(async () => {
      boundary.emitConversationChanged('conversation-a')
    })

    expect(
      await screen.findByText(
        'The cheapest one-way SFO to Pune flight for September 1, 2026 is $503.'
      )
    ).toBeTruthy()
  })

  it('renders streamed reasoning separately from the final answer when Thinking is enabled (#36)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await user.click(await screen.findByRole('button', { name: 'Thinking' }))
    await send('Compare the two release plans', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    expect(boundary.calls[0]!.thinking).toBe(true)
    expect(screen.queryByRole('button', { name: 'Thinking…' })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Message actions' })).toHaveLength(1)

    boundary.emitReasoning(0, 'First compare risk, then reversibility.')
    boundary.emit(0, 'Choose plan B because it is reversible.')

    expect(
      (await screen.findByRole('button', { name: 'Working' })).getAttribute('aria-expanded')
    ).toBe('true')
    const timeline = await screen.findByRole('list', { name: 'Thinking and tool calls' })
    expect(
      await within(timeline).findByText('First compare risk, then reversibility.')
    ).toBeTruthy()
    expect(screen.getByText('Choose plan B because it is reversible.')).toBeTruthy()

    boundary.resolve(0, 'Choose plan B because it is reversible.')

    await user.click(await screen.findByRole('button', { name: 'Work done' }))
    await waitFor(() => expect(thinkingRowsTitled('Reasoning')).toHaveLength(1))
    const settledTimeline = screen.getByRole('list', { name: 'Thinking and tool calls' })
    expect(
      within(settledTimeline).getByText('First compare risk, then reversibility.')
    ).toBeTruthy()
    expect(screen.getByText('Choose plan B because it is reversible.')).toBeTruthy()
    expect(screen.queryByText(/<\/?think>/i)).toBeNull()
  })

  it('ends the live thinking state when tool-call preparation starts', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await user.click(await screen.findByRole('button', { name: 'Thinking' }))
    await send('Create the comic', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))

    await act(async () => boundary.emitReasoning(0, 'Planning ten comic pages.'))
    await waitFor(() => expect(thinkingRowsTitled('Thinking')).toHaveLength(1))

    await act(async () => boundary.emitPreparingToolCalls(0, 'generate_image'))
    expect(await screen.findByText('Preparing image requests…')).toBeTruthy()
    expect(thinkingRowsTitled('Reasoning')).toHaveLength(1)
    expect(thinkingRowsTitled('Thinking')).toHaveLength(0)
  })

  it('reattaches an OpenRouter thinking stream after navigation without losing its phase', async () => {
    const boundary = new ChatBoundary()
    boundary.activeRagStreams.push({
      streamId: 'remote-openrouter-stream',
      conversationId: 'conversation-a',
      content: '',
      reasoning: 'Comparing the current release evidence.',
      reasoningRequested: true,
      phase: 'thinking'
    })
    installBoundary(boundary)

    const firstMount = renderChat({ conversationId: 'conversation-a' })
    expect(await screen.findByText('Comparing the current release evidence.')).toBeTruthy()
    expect(thinkingRowsTitled('Thinking')).toHaveLength(1)

    firstMount.unmount()
    renderChat({ conversationId: 'conversation-a' })

    expect(await screen.findByText('Comparing the current release evidence.')).toBeTruthy()
    expect(thinkingRowsTitled('Thinking')).toHaveLength(1)
    expect(boundary.api.getActiveRagStreams.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('keeps actions off supporting context and below the real assistant reply', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      {
        id: 1,
        role: 'assistant',
        content:
          '<think>__LABEL:Enhanced prompt__\nA cinematic lighthouse in a winter storm.</think>'
      },
      {
        id: 2,
        role: 'assistant',
        content: 'Generated image for: a lighthouse in a winter storm'
      }
    ]
    installBoundary(boundary)

    renderChat({ conversationId: 'conversation-a' })

    const work = await screen.findByRole('button', { name: 'Work done' })
    await userEvent.click(work)
    const disclosure = await screen.findByRole('button', { name: /enhanced prompt/i })
    const answer = screen.getByText('Generated image for: a lighthouse in a winter storm')
    expect(screen.getAllByRole('button', { name: 'Work done' })).toHaveLength(1)
    await openActionsFor('Generated image for: a lighthouse in a winter storm')
    const speak = screen.getByRole('menuitem', { name: 'Speak' })
    expect(disclosure.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0
    )
    expect(answer.compareDocumentPosition(speak) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(screen.getAllByRole('menuitem', { name: 'Copy' })).toHaveLength(1)
    expect(screen.getAllByRole('menuitem', { name: 'Regenerate' })).toHaveLength(1)
  })

  it('keeps the message footer off an intermediate tool thought', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Find the source' },
      {
        id: 21,
        role: 'assistant',
        content: 'Verified the contact before sending.',
        context: {
          toolCalls: [{ name: 'contacts_search', result: 'Found it.', status: 'completed' }]
        }
      },
      {
        id: 22,
        role: 'assistant',
        content: 'The message was sent.',
        context: {
          toolCalls: [{ name: 'computer_use', result: 'Sent it.', status: 'completed' }]
        }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-a' })

    expect(await screen.findByText('The message was sent.')).toBeTruthy()
    expect(screen.queryByText('Verified the contact before sending.')).toBeNull()
    expect(screen.queryByTestId('chat-message-21')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Work done' })).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Work done' }))
    expect(screen.getByRole('button', { name: 'Contacts search, complete' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Computer Use, complete' })).toBeTruthy()
    expect(
      within(screen.getByTestId('chat-message-22')).getByRole('button', { name: 'Message actions' })
    ).toBeTruthy()
  })

  it('keeps one open Work parent for a synced Mobile tool turn before its answer arrives', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 30, role: 'user', content: 'Research this on my phone' },
      {
        id: 31,
        role: 'assistant',
        content: '',
        context: {
          reasoning: 'I will search the web first.',
          toolCalls: [{ name: 'web_search', result: '', status: 'running' }]
        }
      },
      {
        id: 32,
        role: 'tool',
        content: 'First search result.',
        context: { tool: { name: 'web_search', status: 'completed' } }
      },
      {
        id: 33,
        role: 'assistant',
        content: '',
        context: {
          reasoning: 'I will try another source.',
          toolCalls: [{ name: 'search_knowledge_base', result: '', status: 'running' }]
        }
      },
      {
        id: 34,
        role: 'tool',
        content: 'No project context.',
        context: { tool: { name: 'search_knowledge_base', status: 'completed' } }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-a' })

    const work = await screen.findByRole('button', { name: 'Working' })
    expect(screen.getAllByRole('button', { name: 'Working' })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Work done' })).toBeNull()
    expect(work.getAttribute('aria-expanded')).toBe('true')
  })

  it('closes synced Mobile work when Stop keeps a partial answer', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 40, role: 'user', content: 'Research this on my phone' },
      {
        id: 41,
        role: 'assistant',
        content: '',
        context: {
          reasoning: 'I will search the web.',
          toolCalls: [{ name: 'web_search', result: '', status: 'running' }]
        }
      },
      { id: 42, role: 'tool', content: 'Search failed.' },
      {
        id: 43,
        role: 'assistant',
        content: '',
        context: {
          reasoning: 'I should explain the partial result.',
          status: 'cancelled'
        }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-a' })

    const stopped = await screen.findByRole('button', { name: 'Work stopped' })
    expect(screen.getAllByRole('button', { name: 'Work stopped' })).toHaveLength(1)
    expect(screen.queryByText('Thinking unavailable')).toBeNull()
    expect(
      screen.queryByText('This model did not return readable thinking details for this turn.')
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'Working' })).toBeNull()
    fireEvent.click(stopped)
    await waitFor(() => expect(thinkingRowsTitled('Reasoning')).toHaveLength(2))
    expect(await screen.findByText('I should explain the partial result.')).toBeTruthy()
    expect(await screen.findByText('Search failed.')).toBeTruthy()
  })

  it('closes synced Mobile work when Stop occurs before the answer starts', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 44, role: 'user', content: 'Research this on my phone' },
      {
        id: 45,
        role: 'assistant',
        content: '',
        context: {
          toolCalls: [{ name: 'web_search', result: '', status: 'running' }]
        }
      },
      { id: 46, role: 'tool', content: 'Search completed.' },
      {
        id: 47,
        role: 'assistant',
        content: '',
        context: { status: 'cancelled' }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-a' })

    expect(await screen.findByRole('button', { name: 'Work stopped' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Work done' })).toBeNull()
  })

  it('closes synced Mobile work when the model fails after tool calls', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 50, role: 'user', content: 'Research this on my phone' },
      {
        id: 51,
        role: 'assistant',
        content: '',
        context: {
          reasoning: 'I will search the web.',
          toolCalls: [{ name: 'web_search', result: '', status: 'running' }]
        }
      },
      { id: 52, role: 'tool', content: 'Search completed.' },
      {
        id: 53,
        role: 'assistant',
        content: '',
        context: { status: 'failed' }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-a' })

    const failed = await screen.findByRole('button', { name: 'Work failed' })
    expect(screen.queryByRole('button', { name: 'Working' })).toBeNull()
    expect(failed.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(failed)
    expect(await screen.findByText('Search completed.')).toBeTruthy()
  })

  it('strips inline think markers from a plain reply through the real stream parser (#37)', async () => {
    const boundary = new ChatBoundary(() => new ThinkingReader())
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Give me the direct release status', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    expect(boundary.calls[0]!.thinking).toBe(false)

    boundary.emitRaw(0, '<think>internal parser state')
    boundary.emitRaw(0, '</think>The release checks are green.')
    boundary.resolveRaw(0)

    expect(await screen.findByText('The release checks are green.')).toBeTruthy()
    expect(screen.queryByText(/<think>|<\/think>/i)).toBeNull()
    expect(screen.queryByText(/internal parser state<\/think>/i)).toBeNull()
    await waitFor(() =>
      expect(
        boundary.messages['conversation-a']!.some(
          (message) =>
            message.role === 'assistant' && message.content === 'The release checks are green.'
        )
      ).toBe(true)
    )
  })

  it('hides a delimiter-only assistant row synced from a mobile tool turn', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 1, role: 'user', content: 'Look this up' },
      { id: 2, role: 'assistant', content: '<think>  </think>' },
      { id: 3, role: 'assistant', content: 'Synthetic search result' },
      { id: 4, role: 'assistant', content: 'Here is the final answer.' }
    ]
    installBoundary(boundary)

    renderChat({ conversationId: 'conversation-a' })

    expect(await screen.findByText('Synthetic search result')).toBeTruthy()
    expect(screen.getByText('Here is the final answer.')).toBeTruthy()
    expect(screen.queryByText(/<think>|<\/think>/i)).toBeNull()
  })

  it('does not play a canceled synthesis and stops active speech on navigation (#106)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const audios: Array<{ play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn> }> = []
    vi.stubGlobal(
      'Audio',
      class {
        error = null
        onended: (() => void) | null = null
        onerror: (() => void) | null = null
        play = vi.fn(async () => undefined)
        pause = vi.fn()

        constructor(_url: string) {
          audios.push(this)
        }
      }
    )
    const user = userEvent.setup()
    const view = renderChat({ conversationId: 'conversation-b' })

    await screen.findByText('Conversation B baseline')
    await openActionsFor('Conversation B baseline')
    await user.click(screen.getByRole('menuitem', { name: 'Speak' }))
    await waitFor(() => expect(boundary.speechTurns).toHaveLength(1))
    await openActionsFor('Conversation B baseline')
    await user.click(screen.getByRole('menuitem', { name: /Generating/ }))
    boundary.speechTurns[0]!.reject(new Error('canceled synthesis settled late'))
    await openActionsFor('Conversation B baseline')
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Speak' })).toBeTruthy())
    expect(audios).toHaveLength(0)
    expect(screen.queryByRole('alert')).toBeNull()

    await user.click(screen.getByRole('menuitem', { name: 'Speak' }))
    await waitFor(() => expect(boundary.speechTurns).toHaveLength(2))
    boundary.speechTurns[1]!.resolve({ dataUrl: 'data:audio/wav;base64,UklGRg==' })
    await openActionsFor('Conversation B baseline')
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Stop' })).toBeTruthy())
    expect(audios).toHaveLength(1)
    expect(audios[0]!.play).toHaveBeenCalledOnce()

    view.unmount()
    expect(audios[0]!.pause).toHaveBeenCalledOnce()
  })

  it('says a voice is downloading, with its size, before speaking a reply', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-b' })

    await screen.findByText('Conversation B baseline')
    await openActionsFor('Conversation B baseline')
    await user.click(screen.getByRole('menuitem', { name: 'Speak' }))
    await waitFor(() => expect(boundary.speechTurns).toHaveLength(1))
    // The voice is not on this computer yet: the main process fetches it before the first word.
    act(() => boundary.voiceProgress({ progress: 40, totalBytes: 92_361_116 }))

    expect((await screen.findByRole('status')).textContent).toBe(
      'Getting a voice ready · 92 MB · 40%'
    )

    boundary.speechTurns[0]!.resolve({ dataUrl: 'data:audio/wav;base64,UklGRg==' })
    await waitFor(() => expect(screen.queryByText(/Getting a voice ready/)).toBeNull())
  })

  it('ends a voice that is still being made when Stop is pressed or the chat closes', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    const { unmount } = renderChat({ conversationId: 'conversation-b' })
    const keyOf = (call: number): unknown =>
      (boundary.api.speak.mock.calls as unknown[][])[call]![3]

    await screen.findByText('Conversation B baseline')
    await openActionsFor('Conversation B baseline')
    await user.click(screen.getByRole('menuitem', { name: 'Speak' }))
    await waitFor(() => expect(boundary.speechTurns).toHaveLength(1))
    await openActionsFor('Conversation B baseline')
    await user.click(screen.getByRole('menuitem', { name: /Speak|Stop|Generating/ }))
    expect(boundary.api.stopSpeaking).toHaveBeenLastCalledWith(keyOf(0))
    boundary.speechTurns[0]!.reject(new Error('This operation was aborted'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    await openActionsFor('Conversation B baseline')
    await user.click(screen.getByRole('menuitem', { name: 'Speak' }))
    await waitFor(() => expect(boundary.speechTurns).toHaveLength(2))
    unmount()
    expect(boundary.api.stopSpeaking).toHaveBeenLastCalledWith(keyOf(1))
    expect(boundary.api.stopSpeaking).toHaveBeenCalledTimes(2)
  })

  it('shows an actionable error when assistant speech cannot be generated (#105)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-b' })

    await screen.findByText('Conversation B baseline')
    await openActionsFor('Conversation B baseline')
    await user.click(screen.getByRole('menuitem', { name: 'Speak' }))
    await waitFor(() => expect(boundary.speechTurns).toHaveLength(1))
    boundary.speechTurns[0]!.reject(new Error('native worker unavailable'))

    expect((await screen.findByRole('alert')).textContent).toBe('native worker unavailable')
    await openActionsFor('Conversation B baseline')
    expect(screen.getByRole('menuitem', { name: 'Speak' })).toBeTruthy()
  })

  it('sends markdown with a reference definition to speech without crashing', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b']![0]!.content =
      'Read this answer.\n\n[private-source]: https://secret.invalid/token'
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-b' })

    await screen.findByText('Read this answer.')
    await openActionsFor('Read this answer.')
    await user.click(screen.getByRole('menuitem', { name: 'Speak' }))

    await waitFor(() => expect(boundary.speechTurns).toHaveLength(1))
    expect(boundary.api.speak).toHaveBeenCalledWith(
      'Read this answer.',
      undefined,
      expect.any(Function),
      expect.any(String)
    )
  })

  it('streams and persists the first local reply in one assistant bubble (#32)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-b' })

    await send('Give me a local reply', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.emit(0, 'One local response')
    expect(await screen.findByText('One local response')).toBeTruthy()

    boundary.resolve(0, 'One local response')

    await waitFor(() => {
      expect(screen.getAllByText('One local response')).toHaveLength(1)
      expect(
        boundary.messages['conversation-b']!.map(({ role, content }) => [role, content])
      ).toEqual([
        ['assistant', 'Conversation B baseline'],
        ['user', 'Give me a local reply'],
        ['assistant', 'One local response']
      ])
    })
  })

  it('keeps No memory visible and sends the turn without retrieval (#33)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-b' })

    expect(await screen.findByRole('button', { name: /no memory/i })).toBeTruthy()

    await send('Use only this conversation', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    expect(boundary.calls[0]).toMatchObject({
      query: 'Use only this conversation',
      noMemory: true,
      projectId: null,
      conversationId: 'conversation-b'
    })

    boundary.resolve(0, 'Conversation-only answer')
    expect(await screen.findByText('Conversation-only answer')).toBeTruthy()
    expect(screen.getByRole('button', { name: /no memory/i })).toBeTruthy()
  })

  it('stops before the first token and immediately permits the next turn (#38)', async () => {
    const boundary = new ChatBoundary()
    boundary.blockNextUserWrite()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await screen.findByPlaceholderText(/project alpha/i)
    await send('cancel before the model starts', user)
    expect(await screen.findByRole('button', { name: 'Working' })).toBeTruthy()
    expect(screen.getByText('Searching this project…')).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: /stop generating/i }))
    boundary.releaseUserWrite()

    await waitFor(() => expect(boundary.api.ragChat).not.toHaveBeenCalled())
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )
    expect(screen.getByText('cancel before the model starts')).toBeTruthy()

    await send('the next turn still runs', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.resolve(0, 'The next turn completed.')

    expect(await screen.findByText('The next turn completed.')).toBeTruthy()
    expect(boundary.calls[0]!.query).toBe('the next turn still runs')
  })

  it('stops a live stream, retains its partial answer, and clears busy state (#39)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('stream a long response', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.emit(0, 'Partial answer')
    expect(await screen.findByText('Partial answer')).toBeTruthy()

    await user.click(await screen.findByRole('button', { name: /stop generating/i }))
    expect(boundary.cancelRag).toHaveBeenCalledWith(boundary.calls[0]!.streamId)
    boundary.resolve(0, 'Partial answer')

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
      expect(
        boundary.addRagMessage.mock.calls.some(
          (call) => call[1] === 'assistant' && call[2] === 'Partial answer'
        )
      ).toBe(true)
    })
    expect(screen.queryByText('No response returned.')).toBeNull()
  })

  it('keeps tool work in one Work stopped accordion when Stop lands before the answer', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('search and explain the result', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    act(() => {
      boundary.emitToolStep(0, 'web_search')
      boundary.emitToolResult(0, 'web_search', 'Search results are ready.')
    })
    expect(await screen.findByRole('button', { name: 'Searched the web, complete' })).toBeTruthy()

    await user.click(await screen.findByRole('button', { name: /stop generating/i }))

    const stopped = await screen.findByRole('button', { name: 'Work stopped' })
    expect(screen.getAllByRole('button', { name: 'Work stopped' })).toHaveLength(1)
    expect(screen.queryByText('Thinking unavailable')).toBeNull()
    await user.click(stopped)
    expect(screen.getByRole('list', { name: 'Tool calls' })).toBeTruthy()
    expect(await screen.findByText('Search results are ready.')).toBeTruthy()
    await waitFor(() =>
      expect(boundary.messages['conversation-a']?.at(-1)?.context).toMatchObject({
        status: 'cancelled',
        toolCalls: [
          {
            name: 'web_search',
            result: 'Search results are ready.',
            status: 'completed'
          }
        ]
      })
    )
    boundary.resolve(0, '')
  })

  it('stops the live Web Use task owned by the Chat when Stop is pressed', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Find a flight', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    const listCallsBeforeStop = boundary.listTasks.mock.calls.length
    await act(async () => {
      boundary.emitTask({
        taskId: 'web-live-stop',
        journeyId: 'conversation-a',
        kind: 'web_use',
        title: 'Find a flight',
        status: 'running',
        steps: [],
        startedAt: 1,
        updatedAt: 2
      })
    })
    await user.click(await screen.findByRole('button', { name: /stop generating/i }))

    await waitFor(() =>
      expect(boundary.stopComputerTask).toHaveBeenCalledWith('stop', 'web-live-stop')
    )
    expect(boundary.cancelRag).toHaveBeenCalledWith(boundary.calls[0]!.streamId)
    expect(boundary.listTasks).toHaveBeenCalledTimes(listCallsBeforeStop)
  })

  it('stops the live Computer Use task owned by the Chat when Stop is pressed', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Update the desktop app', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    await act(async () => {
      boundary.emitTask({
        taskId: 'computer-live-stop',
        journeyId: 'conversation-a',
        kind: 'computer_use',
        title: 'Update the desktop app',
        status: 'running',
        steps: [],
        startedAt: 1,
        updatedAt: 2
      })
    })

    await user.click(await screen.findByRole('button', { name: /stop generating/i }))

    await waitFor(() =>
      expect(boundary.stopComputerTask).toHaveBeenCalledWith('stop', 'computer-live-stop')
    )
    expect(boundary.cancelRag).toHaveBeenCalledWith(boundary.calls[0]!.streamId)
  })

  it('shows a Stop failure and keeps the originating task busy', async () => {
    const boundary = new ChatBoundary()
    boundary.stopComputerTask.mockResolvedValue(false)
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Find a flight', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    await act(async () => {
      boundary.emitTask({
        taskId: 'web-stop-fails',
        journeyId: 'conversation-a',
        kind: 'web_use',
        title: 'Find a flight',
        status: 'running',
        steps: [],
        startedAt: 1,
        updatedAt: 2
      })
    })

    await user.click(await screen.findByRole('button', { name: /stop generating/i }))

    expect(await screen.findByText('Web Use could not be stopped on this device.')).toBeTruthy()
    expect(screen.getByRole('button', { name: /stop generating/i })).toBeTruthy()
    expect(boundary.cancelRag).not.toHaveBeenCalled()
  })

  it('drains queued messages in send order without duplication or loss (#40)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('first question', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    await send('second question', user)
    expect(await screen.findByText('1 queued')).toBeTruthy()

    boundary.resolve(0, 'First answer')
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    boundary.resolve(1, 'Second answer')

    expect(await screen.findByText('First answer')).toBeTruthy()
    expect(await screen.findByText('Second answer')).toBeTruthy()
    expect(boundary.calls.map((call) => call.query)).toEqual(['first question', 'second question'])
    await waitFor(() => {
      const persisted = boundary.messages['conversation-a']!.map((message) => [
        message.role,
        message.content
      ])
      expect(persisted).toEqual([
        ['user', 'first question'],
        ['assistant', 'First answer'],
        ['user', 'second question'],
        ['assistant', 'Second answer']
      ])
    })
  })

  it('keeps conversation A stream state out of B and completes against A (#41)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    const view = renderChat({ conversationId: 'conversation-a' })

    await send('answer only in A', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.emit(0, 'A partial')
    expect(await screen.findByText('A partial')).toBeTruthy()

    view.rerender(
      <TooltipProvider>
        <MemoryChat openTarget={{ conversationId: 'conversation-b' }} />
      </TooltipProvider>
    )
    expect(await screen.findByText('Conversation B baseline')).toBeTruthy()
    expect(screen.queryByText('A partial')).toBeNull()

    boundary.emit(0, ' must stay in A')
    boundary.resolve(0, 'A completed against A history')
    await waitFor(() =>
      expect(
        boundary.addRagMessage.mock.calls.some(
          (call) =>
            call[0] === 'conversation-a' &&
            call[1] === 'assistant' &&
            call[2] === 'A completed against A history'
        )
      ).toBe(true)
    )
    expect(screen.queryByText('A completed against A history')).toBeNull()

    view.rerender(
      <TooltipProvider>
        <MemoryChat openTarget={{ conversationId: 'conversation-a' }} />
      </TooltipProvider>
    )
    expect(await screen.findByText('A completed against A history')).toBeTruthy()
    expect(boundary.calls[0]!.conversationId).toBe('conversation-a')
  })

  it('restores the comic artifact card from chat storage while generation is still running', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    const view = renderChat({ conversationId: 'conversation-a' })

    await send('<!-- offgrid-action:comic-book -->\nQ: Story length\nA: 10 distinct images', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    expect(await screen.findByRole('button', { name: 'Comic Book' })).toBeTruthy()

    view.rerender(
      <TooltipProvider>
        <MemoryChat openTarget={{ conversationId: 'conversation-b' }} />
      </TooltipProvider>
    )
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Comic Book' })).toBeNull())
    view.rerender(
      <TooltipProvider>
        <MemoryChat openTarget={{ conversationId: 'conversation-a' }} />
      </TooltipProvider>
    )
    expect(await screen.findByRole('button', { name: 'Comic Book' })).toBeTruthy()

    view.unmount()
    renderChat({ conversationId: 'conversation-a' })
    await user.click(await screen.findByRole('button', { name: 'Comic Book' }))
    expect(await screen.findByTitle('artifact')).toBeTruthy()
    expect(
      boundary.messages['conversation-a']!.filter((message) =>
        message.content.startsWith('Comic book reader:')
      )
    ).toHaveLength(1)
  })

  it.each([false, true])(
    'keeps one saved comic message after image completion (failed: %s)',
    async (failed) => {
      const boundary = new ChatBoundary()
      installBoundary(boundary)
      window.api.generateImage = async () => {
        if (failed) throw new Error('Image runtime unavailable')
        return {
          path: '/tmp/comic-page.png',
          dataUrl: 'data:image/png;base64,AA==',
          seed: 1,
          syncId: 'comic-page',
          model: 'test-image',
          prompt: 'A tree'
        }
      }
      window.api.deleteArtifact = async () => true
      const user = userEvent.setup()
      const view = renderChat({ conversationId: 'conversation-a' })
      await send('<!-- offgrid-action:comic-book -->\nQ: Story length\nA: 10 distinct images', user)
      await waitFor(() => expect(boundary.calls).toHaveLength(1))
      boundary.resolve(0, 'Comic response', {
        imageRequests: [{ prompt: 'PAGE STORY: A test page\nILLUSTRATION: A tree' }]
      })
      await waitFor(() => {
        const saved = boundary.messages['conversation-a']!.filter(
          (message) => message.role === 'assistant'
        )
        expect(saved).toHaveLength(1)
        expect(saved[0]!.content).toContain(failed ? 'Comic response' : '1 of 10 pages ready')
      })
      view.unmount()
      renderChat({ conversationId: 'conversation-a' })
      if (failed) {
        expect(await screen.findByText('Comic response')).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Comic Book' })).toBeNull()
      } else {
        expect(await screen.findByRole('button', { name: 'Comic Book' })).toBeTruthy()
      }
    }
  )

  it('keeps a result and its artifact attributed to the project captured at send time (#42)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('build the alpha status card', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))

    // Switch this chat's memory scope to a different project AFTER sending, via the scope
    // selector (targeted by its title so it is not confused with the header's "In Project…"
    // link, which shares the project name). The header then reflects the new active project;
    // the already-sent turn must stay attributed to alpha (asserted below).
    const scopeButton = screen.getByTitle(/choose what this chat can draw on/i)
    scopeButton.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(scopeButton.getAttribute('data-state')).toBe('open'))
    await user.click(await screen.findByRole('menuitem', { name: /project beta/i }))
    expect(await screen.findByRole('button', { name: /in project beta/i })).toBeTruthy()

    boundary.resolve(0, 'Alpha result\n```html\n<div>Alpha artifact</div>\n```')

    await waitFor(() => expect(boundary.saveArtifact).toHaveBeenCalledTimes(1))
    expect(boundary.calls[0]!.projectId).toBe('project-alpha')
    expect(boundary.saveArtifact).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conversation-a',
        projectId: 'project-alpha',
        kind: 'html',
        code: '<div>Alpha artifact</div>'
      })
    )
    expect(await screen.findByRole('button', { name: 'HTML page' })).toBeTruthy()
  })

  it('regenerates from the same user turn without duplicating it (#47)', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Explain the release gate' },
      { id: 21, role: 'assistant', content: 'Original explanation', context: { unified: [] } }
    ]
    boundary.conversations[0]!.message_count = 2
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await screen.findByText('Original explanation')
    await openActionsFor('Original explanation')
    await user.click(screen.getByRole('menuitem', { name: /^regenerate$/i }))
    await waitFor(() => expect(boundary.calls).toHaveLength(1))

    expect(boundary.calls[0]).toMatchObject({
      query: 'Explain the release gate',
      projectId: 'project-alpha',
      conversationId: 'conversation-a'
    })
    expect(screen.getAllByText('Explain the release gate')).toHaveLength(1)

    boundary.resolve(0, 'Updated explanation')

    expect(await screen.findByText('Updated explanation')).toBeTruthy()
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText('Original explanation')).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Next response' }))
    expect(screen.queryByText('Original explanation')).toBeNull()
    expect(screen.getAllByText('Explain the release gate')).toHaveLength(1)
    // Both answers are kept; the chat reads with the newer one.
    await waitFor(() =>
      expect(
        boundary.messages['conversation-a']!.map(({ role, content }) => [role, content])
      ).toEqual([
        ['user', 'Explain the release gate'],
        ['assistant', 'Original explanation'],
        ['assistant', 'Updated explanation']
      ])
    )
    expect(
      (await boundary.api.getRagMessages('conversation-a')).map(({ role, content }) => [
        role,
        content
      ])
    ).toEqual([
      ['user', 'Explain the release gate'],
      ['assistant', 'Updated explanation']
    ])
  })

  it('keeps Resend disabled until the active reply finishes, then regenerates one turn', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Explain the release gate' }
    ]
    boundary.conversations[0]!.message_count = 1
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Add the missing release detail', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))

    await openActionsFor('Add the missing release detail')
    const inFlightResend = screen.getByRole('menuitem', { name: 'Resend' })
    expect(inFlightResend.hasAttribute('data-disabled')).toBe(true)
    await user.click(inFlightResend)
    await user.keyboard('{Escape}')
    expect(boundary.calls).toHaveLength(1)
    expect(screen.getAllByText('Add the missing release detail')).toHaveLength(1)

    boundary.resolve(0, 'The release detail is ready.')
    expect(await screen.findByText('The release detail is ready.')).toBeTruthy()
    await openActionsFor('Add the missing release detail')
    const resend = screen.getByRole('menuitem', { name: 'Resend' })
    expect(resend.hasAttribute('data-disabled')).toBe(false)
    await user.click(resend)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))

    expect(boundary.calls[1]).toMatchObject({
      query: 'Add the missing release detail',
      conversationId: 'conversation-a'
    })
    expect(screen.getAllByText('Add the missing release detail')).toHaveLength(1)
  })

  it('stops the originating live Web Use task before resending or editing its instruction', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Find the lowest flight price' },
      { id: 21, role: 'assistant', content: 'I am searching now.', context: { unified: [] } }
    ]
    boundary.conversations[0]!.message_count = 2
    boundary.listTasks.mockResolvedValue([
      {
        taskId: 'web-live-1',
        journeyId: 'conversation-a',
        kind: 'web_use',
        title: 'Find the lowest flight price',
        status: 'running',
        steps: [],
        startedAt: 1,
        updatedAt: 2
      }
    ])
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await screen.findByText('Find the lowest flight price')
    await openActionsFor('Find the lowest flight price')
    await user.click(screen.getByRole('menuitem', { name: 'Resend' }))
    await waitFor(() =>
      expect(boundary.stopComputerTask).toHaveBeenCalledWith('stop', 'web-live-1')
    )
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    expect(boundary.stopComputerTask.mock.invocationCallOrder[0]).toBeLessThan(
      boundary.api.toolChat.mock.invocationCallOrder[0]!
    )

    await openActionsFor('Find the lowest flight price')
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    await waitFor(() => expect(boundary.stopComputerTask).toHaveBeenCalledTimes(2))
  })

  it('shows Thinking and the live Web Use row while an edited turn is running', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Find flights to Pune' },
      { id: 21, role: 'assistant', content: 'Old answer', context: { unified: [] } }
    ]
    boundary.conversations[0]!.message_count = 2
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await user.click(await screen.findByRole('button', { name: 'Thinking' }))
    await openActionsFor('Find flights to Pune')
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    await menuGone()
    const editor = screen.getByDisplayValue('Find flights to Pune')
    await user.clear(editor)
    await user.type(editor, 'Find one-way flights to Pune')
    await user.click(await screen.findByRole('button', { name: 'Save & submit' }))

    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    expect(screen.queryByRole('button', { name: 'Thinking…' })).toBeNull()

    act(() => boundary.emitReasoning(0, 'Checking the edited route and date.'))
    expect(await screen.findByText('Checking the edited route and date.')).toBeTruthy()

    act(() => {
      boundary.emitTask({
        taskId: 'web-edit-live',
        journeyId: 'conversation-a',
        kind: 'web_use',
        title: 'Find one-way flights to Pune',
        status: 'running',
        currentAction: 'Entering the destination airport',
        steps: [],
        startedAt: 1,
        updatedAt: 2
      })
    })

    expect(await screen.findByRole('button', { name: 'Web Use, running' })).toBeTruthy()
    expect(screen.getByText('Entering the destination airport')).toBeTruthy()
  })

  it('shows a failed turn, clears busy state, and permits the next send (#48)', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('first turn fails', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.reject(0, new Error('local model unavailable'))

    expect(await screen.findByText('local model unavailable')).toBeTruthy()
    expect(
      screen.queryByText('Sorry, something went wrong while generating a response.')
    ).toBeNull()
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )

    await send('second turn succeeds', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    boundary.resolve(1, 'Recovery answer')

    expect(await screen.findByText('Recovery answer')).toBeTruthy()
    expect(boundary.calls.map(({ query }) => query)).toEqual([
      'first turn fails',
      'second turn succeeds'
    ])
  })

  it('keeps what already streamed when the engine fails mid-answer, with the error under it', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('write the long answer', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.emit(0, 'The first half of the answer arrived.')
    expect(await screen.findByText(/The first half of the answer arrived\./)).toBeTruthy()
    // The engine goes away (the app closing, a crash) before the answer ends.
    boundary.reject(0, new Error('connect ECONNREFUSED 127.0.0.1:8439'))

    expect(await screen.findByText(/connect ECONNREFUSED/)).toBeTruthy()
    expect(screen.getByText(/The first half of the answer arrived\./)).toBeTruthy()
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )
  })

  it('shows the remote provider failure instead of hiding it behind a generic error', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('start a web task', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.reject(
      0,
      new Error(
        "Error invoking remote method 'tools:chat': Error: Remote text model returned HTTP 400 from Azure: Invalid task_plan schema."
      )
    )

    expect(
      await screen.findByText(
        'Remote text model returned HTTP 400 from Azure: Invalid task_plan schema.'
      )
    ).toBeTruthy()
    expect(
      screen.queryByText('Sorry, something went wrong while generating a response.')
    ).toBeNull()
  })
  it.each(['GenerationFailure', 'ModelServerError'])(
    'shows only the reason when a model fails to load, never the name of the error (%s)',
    async (name) => {
      const boundary = new ChatBoundary()
      installBoundary(boundary)
      const user = userEvent.setup()
      renderChat({ conversationId: 'conversation-a' })

      await send('say hello', user)
      await waitFor(() => expect(boundary.calls).toHaveLength(1))
      boundary.reject(
        0,
        new Error(
          `Error invoking remote method 'tools:chat': ${name}: The model file is damaged or incomplete. Download it again.`
        )
      )

      expect(
        await screen.findByText('The model file is damaged or incomplete. Download it again.')
      ).toBeTruthy()
      expect(screen.queryByText(new RegExp(name))).toBeNull()
    }
  )

  it.each(['done', 'error', 'cancel'] as const)(
    'settles a reload-mid-stream with no sender on %s and drains the restored queue',
    async (type) => {
      const boundary = new ChatBoundary()
      boundary.messages['conversation-a'] = [
        { id: 'q', role: 'user', content: 'Question before reload' }
      ]
      boundary.activeRagStreams.push({
        streamId: 'orphan',
        conversationId: 'conversation-a',
        content: 'Partial after reload',
        reasoning: 'Partial reasoning',
        reasoningRequested: true,
        phase: 'answering'
      })
      boundary.settings.chatQueuedMessages = {
        'conversation-a': [
          { text: 'Restored queued question', atts: [], projectId: null, mode: 'ask' }
        ]
      }
      installBoundary(boundary)
      renderChat({ conversationId: 'conversation-a' })
      await screen.findByText('Partial after reload')
      await screen.findByText('1 queued')
      act(() => {
        boundary.activeRagStreams.length = 0
        boundary.emitStream({ streamId: 'orphan', type })
      })
      await waitFor(() => expect(boundary.calls).toHaveLength(1))
      expect(boundary.calls[0]!.query).toBe('Restored queued question')
      expect(boundary.messages['conversation-a']).toContainEqual(
        expect.objectContaining({
          role: 'assistant',
          content: 'Partial after reload',
          context: expect.objectContaining({ reasoning: 'Partial reasoning' })
        })
      )
      expect(
        boundary.messages['conversation-a']!.filter(
          (message) => message.content === 'Partial after reload'
        )
      ).toHaveLength(1)
      expect(
        boundary.addRagMessage.mock.calls.filter(
          ([, role, content]) => role === 'assistant' && content === 'Partial after reload'
        )
      ).toHaveLength(1)
      act(() => boundary.emitStream({ streamId: 'orphan', type }))
      expect(screen.getAllByText('Partial after reload')).toHaveLength(1)
      boundary.resolve(0, 'Restored queue answer')
      await screen.findByText('Restored queue answer')
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
      )
    }
  )

  it('ordinary Stop after remount saves one partial and keeps both queued drafts for after the next message', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    const view = renderChat({ conversationId: 'conversation-a' })
    await send('Hold this reply open.', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    act(() => boundary.emit(0, 'The first reply is still running.'))
    // Native cancellation resolves with the streamed partial instead of rejecting.
    boundary.cancelRag.mockImplementation(() => {
      boundary.activeRagStreams.length = 0
      boundary.resolve(0, 'The first reply is still running.')
    })
    await send('Queue this first.', user)
    await screen.findByText('1 queued')
    boundary.activeRagStreams.push({
      streamId: boundary.calls[0]!.streamId,
      conversationId: 'conversation-a',
      content: 'The first reply is still running.',
      reasoning: '',
      reasoningRequested: false,
      phase: 'answering'
    })
    view.unmount()
    renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('The first reply is still running.')
    await screen.findByText('1 queued')
    await send('Queue this second.', user)
    await screen.findByText('2 queued')
    await user.click(await screen.findByRole('button', { name: /stop generating/i }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )
    act(() => boundary.emitStream({ streamId: boundary.calls[0]!.streamId, type: 'done' }))
    await send('Send this ahead of the queue.', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    boundary.resolve(1, 'The urgent reply is complete.')
    await screen.findByText('The urgent reply is complete.')
    await waitFor(() => expect(boundary.calls).toHaveLength(3))
    boundary.resolve(2, 'First queued reply.')
    await waitFor(() => expect(boundary.calls).toHaveLength(4))
    boundary.resolve(3, 'Second queued reply.')
    await screen.findByText('Second queued reply.')
    expect(boundary.calls.map(({ query }) => query)).toEqual([
      'Hold this reply open.',
      'Send this ahead of the queue.',
      'Queue this first.',
      'Queue this second.'
    ])
    expect(
      boundary.messages['conversation-a']!.filter(
        (message) => message.content === 'The first reply is still running.'
      )
    ).toHaveLength(1)
    expect(
      boundary.addRagMessage.mock.calls.filter(
        ([, role, content]) =>
          role === 'assistant' && content === 'The first reply is still running.'
      )
    ).toHaveLength(1)
    expect(screen.getAllByText('The first reply is still running.')).toHaveLength(1)
    expect(screen.queryByText(/\d queued/)).toBeNull()
    cleanup()
    renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('The first reply is still running.')
    expect(screen.getAllByText('The first reply is still running.')).toHaveLength(1)
  })

  it('Stop during resend retains the earlier answer and one partial version', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })
    await send('Question to resend', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.resolve(0, 'Earlier answer')
    await screen.findByText('Earlier answer')
    await openActionsFor('Question to resend')
    await user.click(screen.getByRole('menuitem', { name: 'Resend' }))
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    act(() => boundary.emit(1, 'Partial resend'))
    await screen.findByText('Partial resend')
    await user.click(await screen.findByRole('button', { name: /stop generating/i }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )
    // Each answer is its own saved version; the partial one is shown.
    await waitFor(() =>
      expect(savedAnswers(boundary)).toEqual(['Earlier answer', 'Partial resend'])
    )
    expect(await shownAnswers(boundary)).toEqual(['Partial resend'])
  })

  it('shows the version arrows while a regenerated answer streams and lets the user flip back', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Explain the release gate' },
      { id: 21, role: 'assistant', content: 'Original explanation', context: { unified: [] } }
    ]
    boundary.conversations[0]!.message_count = 2
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await screen.findByText('Original explanation')
    await openActionsFor('Original explanation')
    await user.click(screen.getByRole('menuitem', { name: /^regenerate$/i }))
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    act(() => boundary.emit(0, 'Streaming replacement'))
    await screen.findByText('Streaming replacement')

    // The in-progress answer is the newest version while it streams.
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText('Original explanation')).toBeTruthy()
    expect(await screen.findByText(versionIs('1/2'))).toBeTruthy()
    expect(screen.queryByText('Streaming replacement')).toBeNull()
    act(() => boundary.emit(0, ' keeps arriving'))
    await user.click(await screen.findByRole('button', { name: 'Next response' }))
    expect(await screen.findByText('Streaming replacement keeps arriving')).toBeTruthy()
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()

    boundary.resolve(0, 'Streaming replacement keeps arriving')
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
  })

  it('keeps every earlier version on a stopped answer, including after a reload', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Explain the release gate' },
      { id: 21, role: 'assistant', content: 'Original explanation', context: { unified: [] } }
    ]
    boundary.conversations[0]!.message_count = 2
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await screen.findByText('Original explanation')
    await openActionsFor('Original explanation')
    await user.click(screen.getByRole('menuitem', { name: /^regenerate$/i }))
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    act(() => boundary.emit(0, 'Stopped halfway'))
    await screen.findByText('Stopped halfway')
    await user.click(await screen.findByRole('button', { name: /stop generating/i }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )

    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText('Original explanation')).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Next response' }))
    expect(await screen.findByText('Stopped halfway')).toBeTruthy()

    cleanup()
    renderChat({ conversationId: 'conversation-a' })
    expect(await screen.findByText('Stopped halfway')).toBeTruthy()
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText('Original explanation')).toBeTruthy()
  })

  it('keeps the version arrows on an answer stopped while it was still thinking', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Explain the release gate' },
      { id: 21, role: 'assistant', content: 'Original explanation', context: { unified: [] } }
    ]
    boundary.conversations[0]!.message_count = 2
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await screen.findByText('Original explanation')
    await openActionsFor('Original explanation')
    await user.click(screen.getByRole('menuitem', { name: /^regenerate$/i }))
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    act(() => boundary.emitReasoning(0, 'Weighing which gate matters most.'))
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: /stop generating/i }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )

    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText('Original explanation')).toBeTruthy()
    await waitFor(() => expect(savedAnswers(boundary)).toEqual(['Original explanation', '']))
  })

  /** Regenerate a saved answer and leave the new version streaming, as main reports it. */
  async function regenerateThenRemount(
    boundary: ChatBoundary,
    user: ReturnType<typeof userEvent.setup>
  ): Promise<void> {
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'Explain the release gate' },
      { id: 21, role: 'assistant', content: 'Original explanation', context: { unified: [] } }
    ]
    boundary.conversations[0]!.message_count = 2
    installBoundary(boundary)
    const view = renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('Original explanation')
    await openActionsFor('Original explanation')
    await user.click(screen.getByRole('menuitem', { name: /^regenerate$/i }))
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    act(() => boundary.emit(0, 'Streaming replacement'))
    await screen.findByText('Streaming replacement')
    // Main names the reply with an id it minted; it does not know which saved answer is replaced.
    boundary.activeRagStreams.push({
      streamId: boundary.calls[0]!.streamId,
      conversationId: 'conversation-a',
      messageId: 'reply-minted-by-main',
      content: 'Streaming replacement',
      reasoning: '',
      reasoningRequested: false,
      phase: 'answering'
    })
    view.unmount()
    renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('Streaming replacement')
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
  }

  it('keeps the versions of a regenerated answer that is still streaming after a remount', async () => {
    const boundary = new ChatBoundary()
    const user = userEvent.setup()
    await regenerateThenRemount(boundary, user)

    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    expect(screen.queryByText('Original explanation')).toBeNull()
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText('Original explanation')).toBeTruthy()
    expect(await screen.findByText(versionIs('1/2'))).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Next response' }))
    expect(await screen.findByText('Streaming replacement')).toBeTruthy()

    boundary.activeRagStreams.length = 0
    boundary.resolve(0, 'Finished replacement')
    await screen.findByText('Finished replacement')
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    expect(savedAnswers(boundary)).toEqual(['Original explanation', 'Finished replacement'])
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText('Original explanation')).toBeTruthy()
  })

  it('keeps every version when a regenerated answer is stopped after a remount', async () => {
    const boundary = new ChatBoundary()
    const user = userEvent.setup()
    await regenerateThenRemount(boundary, user)
    act(() => boundary.emit(0, ' and more'))
    await screen.findByText('Streaming replacement and more')
    await user.click(await screen.findByRole('button', { name: /stop generating/i }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )

    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    expect(savedAnswers(boundary)).toEqual([
      'Original explanation',
      'Streaming replacement and more'
    ])
    expect(await shownAnswers(boundary)).toEqual(['Streaming replacement and more'])

    cleanup()
    renderChat({ conversationId: 'conversation-a' })
    expect(await screen.findByText('Streaming replacement and more')).toBeTruthy()
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText('Original explanation')).toBeTruthy()
  })

  it('keeps the earlier image as a version when an image answer is regenerated', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 20, role: 'user', content: 'a red fox' },
      {
        id: 21,
        role: 'assistant',
        content: 'Generated for: a red fox',
        context: { imageRef: { id: 'fox-1', path: '/images/fox-1.png' } }
      }
    ]
    boundary.conversations[0]!.message_count = 2
    const generateImage = vi.fn(async (request: { prompt: string }) => ({
      dataUrl: 'data:image/png;base64,Rk9YMg==',
      path: '/images/fox-2.png',
      syncId: 'fox-2',
      prompt: request.prompt
    }))
    Object.assign(boundary.api, {
      imageGenStatus: vi.fn(async () => ({
        available: true,
        models: ['image.gguf'],
        active: 'image.gguf'
      })),
      generateImage,
      imageGenConversationPersisted: vi.fn(async () => {})
    })
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })
    const imageSources = (): string[] =>
      [...document.querySelectorAll('img')].map((image) => image.getAttribute('src') ?? '')

    await screen.findByText('Generated for: a red fox')
    expect(imageSources().some((src) => src.includes('fox-1.png'))).toBe(true)
    await user.click(await screen.findByRole('button', { name: /^image$/i }))
    await openActionsFor('a red fox')
    await user.click(screen.getByRole('menuitem', { name: 'Resend' }))
    await waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1))

    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    // The new picture, from its data or from its saved file once the chat is read back.
    await waitFor(() =>
      expect(
        imageSources().some(
          (src) => src === 'data:image/png;base64,Rk9YMg==' || src.includes('fox-2.png')
        )
      ).toBe(true)
    )
    expect(imageSources().some((src) => src.includes('fox-1.png'))).toBe(false)
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText(versionIs('1/2'))).toBeTruthy()
    expect(imageSources().some((src) => src.includes('fox-1.png'))).toBe(true)
    await user.click(await screen.findByRole('button', { name: 'Next response' }))
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    expect(imageSources().some((src) => src.includes('fox-2.png'))).toBe(true)

    // Each picture is its own saved version.
    const saved = boundary.messages['conversation-a']!.filter(
      (message) => message.role === 'assistant'
    )
    expect(saved.map((message) => (message.context as { imageRef?: unknown })?.imageRef)).toEqual([
      expect.objectContaining({ path: '/images/fox-1.png' }),
      expect.objectContaining({ id: 'fox-2', path: '/images/fox-2.png' })
    ])
    expect(JSON.stringify(saved[0]!.context)).not.toContain('base64')

    cleanup()
    renderChat({ conversationId: 'conversation-a' })
    expect(await screen.findByText(versionIs('2/2'))).toBeTruthy()
    expect(imageSources().some((src) => src.includes('fox-2.png'))).toBe(true)
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    expect(await screen.findByText(versionIs('1/2'))).toBeTruthy()
    expect(imageSources().some((src) => src.includes('fox-1.png'))).toBe(true)
  })

  it('Stop after remount saves an unclaimed partial once and holds both queued drafts until Send', async () => {
    const boundary = new ChatBoundary()
    boundary.activeRagStreams.push({
      streamId: 'orphan-stop',
      conversationId: 'conversation-a',
      content: 'Unclaimed partial',
      reasoning: 'Unclaimed reasoning',
      reasoningRequested: true,
      phase: 'answering'
    })
    installBoundary(boundary)
    const user = userEvent.setup()
    const view = renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('Unclaimed partial')
    await send('Queue this first.', user)
    await screen.findByText('1 queued')
    view.unmount()
    renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('Unclaimed partial')
    await screen.findByText('1 queued')
    await send('Queue this second.', user)
    await screen.findByText('2 queued')
    await user.click(await screen.findByRole('button', { name: /stop generating/i }))
    await waitFor(() =>
      expect(boundary.messages['conversation-a']).toContainEqual(
        expect.objectContaining({
          content: 'Unclaimed partial',
          context: expect.objectContaining({
            status: 'cancelled',
            reasoning: 'Unclaimed reasoning'
          })
        })
      )
    )
    expect(boundary.cancelRag).toHaveBeenCalledWith('orphan-stop')
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )
    act(() => boundary.emitStream({ streamId: 'orphan-stop', type: 'cancel' }))
    expect(boundary.calls).toHaveLength(0)
    expect(
      boundary.messages['conversation-a']!.filter(
        (message) => message.content === 'Unclaimed partial'
      )
    ).toHaveLength(1)
    expect(
      boundary.addRagMessage.mock.calls.filter(
        ([, role, content]) => role === 'assistant' && content === 'Unclaimed partial'
      )
    ).toHaveLength(1)
    expect(screen.getAllByText('Unclaimed partial')).toHaveLength(1)
    await screen.findByText('2 queued')
    await user.click(screen.getByRole('button', { name: 'Send queued messages' }))
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.resolve(0, 'First completed')
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    boundary.resolve(1, 'Second completed')
    await screen.findByText('Second completed')
    expect(boundary.calls.map(({ query }) => query)).toEqual([
      'Queue this first.',
      'Queue this second.'
    ])
    expect(screen.queryByText(/\d queued/)).toBeNull()
  })

  it('persists the selected answer and retains its full record after failed regeneration', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 'q', role: 'user', content: 'Original question' },
      {
        id: 'a',
        role: 'assistant',
        content: 'Original answer',
        context: {
          unified: [],
          reasoning: 'Original reasoning',
          metrics: { completionTokens: 7 },
          toolCalls: [{ name: 'web_search', result: 'Original source', status: 'completed' }]
        }
      }
    ]
    installBoundary(boundary)
    const user = userEvent.setup()
    const view = renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('Original answer')
    await openActionsFor('Original answer')
    await user.click(screen.getByRole('menuitem', { name: 'Regenerate' }))
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    act(() => boundary.reject(0, new Error('Regenerate failed')))
    await screen.findByText('Original answer')
    await waitFor(() =>
      expect(boundary.messages['conversation-a']![1]).toMatchObject({
        content: 'Original answer',
        context: {
          reasoning: 'Original reasoning',
          metrics: { completionTokens: 7 },
          toolCalls: [{ result: 'Original source' }]
        }
      })
    )
    await user.click(await screen.findByRole('button', { name: 'Next response' }))
    await screen.findByText('Regenerate failed')
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    await waitFor(() =>
      expect(boundary.messages['conversation-a']![1]!.content).toBe('Original answer')
    )
    view.unmount()
    renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('Original answer')
    await send('Follow up', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    expect(vi.mocked(boundary.api.toolChat).mock.calls[1]![1]).toEqual(
      // Earlier turns carry their day (a dated header and createdAt); the pair is what matters.
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.stringContaining('Original question')
        }),
        expect.objectContaining({ role: 'assistant', content: 'Original answer' })
      ])
    )
    boundary.resolve(1, 'Follow up answer')
  })

  it('starts fresh versions on edit and sends matched question and answer pairs after selecting a version', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-a'] = [
      { id: 'q', role: 'user', content: 'Old question' },
      { id: 'a', role: 'assistant', content: 'Old branch answer' }
    ]
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('Old question')
    await openActionsFor('Old question')
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
    await menuGone()
    const editor = screen.getByDisplayValue('Old question')
    await user.clear(editor)
    await user.type(editor, 'Edited question')
    await user.click(await screen.findByRole('button', { name: 'Save & submit' }))
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    boundary.resolve(0, 'Edited first answer')
    await screen.findByText('Edited first answer')
    expect(screen.queryByRole('button', { name: 'Previous response' })).toBeNull()
    // The old question and its answer stay, as the first version of the question.
    expect(await screen.findByRole('button', { name: 'Previous question' })).toBeTruthy()
    expect(boundary.messages['conversation-a']!.map(({ content }) => content)).toEqual([
      'Old question',
      'Old branch answer',
      'Edited question',
      'Edited first answer'
    ])
    await openActionsFor('Edited first answer')
    await user.click(screen.getByRole('menuitem', { name: 'Regenerate' }))
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    boundary.resolve(1, 'Edited second answer')
    await screen.findByText('Edited second answer')
    await user.click(await screen.findByRole('button', { name: 'Previous response' }))
    await screen.findByText('Edited first answer')
    await send('Follow up after edit', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(3))
    const history = vi.mocked(boundary.api.toolChat).mock.calls[2]![1]
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.stringContaining('Edited question')
        }),
        expect.objectContaining({ role: 'assistant', content: 'Edited first answer' })
      ])
    )
    expect(JSON.stringify(history)).not.toContain('Old branch answer')
    boundary.resolve(2, 'Matched follow up')
    await screen.findByText('Matched follow up')
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /stop generating/i })).toBeNull()
    )

    // Going back to the old question brings back its answer, and only its answer.
    await user.click(await screen.findByRole('button', { name: 'Previous question' }))
    expect(await screen.findByText('Old branch answer')).toBeTruthy()
    expect(screen.queryByText('Matched follow up')).toBeNull()
  })

  it('Send Now saves an unclaimed partial response and drains the urgent item', async () => {
    const boundary = new ChatBoundary()
    boundary.activeRagStreams.push({
      streamId: 'orphan-urgent',
      conversationId: 'conversation-a',
      content: 'Urgent partial',
      reasoning: 'Urgent reasoning',
      reasoningRequested: true,
      phase: 'answering'
    })
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })
    await screen.findByText('Urgent partial')
    await screen.findByPlaceholderText('Ask about “Project Alpha”…')
    const composer = screen.getByRole('textbox', { name: 'Message' })
    await user.clear(composer)
    await user.type(composer, 'Send this now')
    expect((composer as HTMLTextAreaElement).value).toBe('Send this now')
    await user.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    expect(boundary.calls[0]!.query).toBe('Send this now')
    expect(boundary.cancelRag).toHaveBeenCalledWith('orphan-urgent')
    expect(boundary.messages['conversation-a']).toContainEqual(
      expect.objectContaining({
        content: 'Urgent partial',
        context: expect.objectContaining({ status: 'cancelled' })
      })
    )
    boundary.resolve(0, 'Urgent answer')
    await screen.findByText('Urgent answer')
  })

  it('does not cancel an urgent run that starts while task Stop is pending', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })
    await send('Original run', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    act(() =>
      boundary.emitTask({
        taskId: 'task-stop-race',
        journeyId: 'conversation-a',
        kind: 'web_use',
        title: 'Task',
        status: 'running',
        steps: [],
        startedAt: 1,
        updatedAt: 2
      })
    )
    boundary.stopComputerTask.mockImplementation(async () => {
      boundary.resolve(0, 'Original completed before Stop')
      await waitFor(() => expect(boundary.calls).toHaveLength(2))
      return true
    })
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Urgent replacement')
    await user.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    await waitFor(() => expect(boundary.stopComputerTask).toHaveBeenCalled())
    expect(boundary.cancelRag).not.toHaveBeenCalledWith(boundary.calls[1]!.streamId)
    boundary.resolve(1, 'Urgent survives')
    await screen.findByText('Urgent survives')
  })
  it('does not cancel the urgent send if the original settles during queue persistence', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })
    await send('Original before queue save', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))
    let releaseSave: (() => void) | undefined
    const save = new Promise<void>((resolve) => {
      releaseSave = resolve
    })
    boundary.api.saveSetting.mockImplementationOnce(async (key, value) => {
      await save
      boundary.settings[key] = structuredClone(value)
    })
    const composer = screen.getByRole('textbox', { name: 'Message' })
    await user.clear(composer)
    await user.type(composer, 'Urgent after queue save')
    await user.keyboard('{Control>}{Enter}{/Control}')
    act(() => boundary.resolve(0, 'Original saved'))
    await waitFor(() => expect(boundary.calls).toHaveLength(2))
    await act(async () => {
      releaseSave!()
      await save
    })
    expect(boundary.cancelRag).not.toHaveBeenCalledWith(boundary.calls[1]!.streamId)
    boundary.resolve(1, 'Urgent saved')
    await screen.findByText('Urgent saved')
  })
})
