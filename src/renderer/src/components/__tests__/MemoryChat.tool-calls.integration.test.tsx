// @vitest-environment jsdom

// Integration: tool calls persist on an assistant message and are readable. A message
// loaded with context.toolCalls renders each call as an inline disclosure; expanding it keeps
// the full result in the conversation instead of opening a separate viewer.
// Real MemoryChat through the chat-boundary harness; only the window.api seam is faked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ChatBoundary, installBoundary, renderChat, send } from './harness/chat-boundary'
import { resetTaskSessionStoreForTests } from '@renderer/lib/task-session-store'
import {
  closeTaskWorkspace,
  onOpenTaskSidePanel,
  type OpenTaskPanelRequest
} from '@renderer/lib/task-side-panel'

const LONG_RESULT =
  'GitHub — off-grid-ai/OGAD: Off Grid AI Desktop, a local-first on-device AI runtime.'

/** "Work done" is drawn from the saved turn, once the chat has read the conversation. */
async function openCompletedWork(): Promise<void> {
  await userEvent.click(await screen.findByRole('button', { name: 'Work done' }))
}

describe('<MemoryChat/> tool calls — persistent + inline', () => {
  beforeEach(() => {
    resetTaskSessionStoreForTests()
    closeTaskWorkspace()
    ;(Element.prototype as unknown as { scrollIntoView(): void }).scrollIntoView = () => {}
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      cb(0)
      return 1
    }
  })
  afterEach(() => {
    cleanup()
    closeTaskWorkspace()
    resetTaskSessionStoreForTests()
    vi.unstubAllGlobals()
  })

  it('opens a persisted Web Use timeline row on its exact task detail', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b'] = [
      {
        id: 1,
        role: 'assistant',
        content: 'The research is ready.',
        context: {
          unified: [],
          toolCalls: [
            {
              name: 'web_use',
              status: 'completed',
              result: 'Task reference: memory-web-task.'
            }
          ]
        }
      }
    ]
    installBoundary(boundary)
    window.api.tasks = {
      list: vi.fn(async () => [
        {
          taskId: 'memory-web-task',
          kind: 'web_use' as const,
          title: 'Research suppliers',
          status: 'done' as const,
          steps: ['Saved the result'],
          startedAt: 1,
          updatedAt: 2
        }
      ]),
      retryAvailability: vi.fn(async () => ({ available: false })),
      retry: vi.fn(async () => ({ available: false })),
      guideAvailability: vi.fn(async () => ({ available: false })),
      guideTask: vi.fn(async () => ({ available: false, accepted: false })),
      onChanged: vi.fn(() => () => undefined)
    }
    const requests: OpenTaskPanelRequest[] = []
    const offOpen = onOpenTaskSidePanel((request) => requests.push(request))
    renderChat({ conversationId: 'conversation-b' })

    await openCompletedWork()
    await userEvent.click(await screen.findByRole('button', { name: 'Web Use, complete' }))
    expect(requests.at(-1)).toEqual({
      taskId: 'memory-web-task',
      kind: 'web_use',
      detail: true
    })
    offOpen()
  })

  it('renders each tool call before its answer and expands the full result inline', async () => {
    const boundary = new ChatBoundary()
    // An assistant turn that already ran tools — persisted via context.toolCalls.
    boundary.messages['conversation-b'] = [
      {
        id: 1,
        role: 'assistant',
        content: 'Here is what I found.',
        context: {
          unified: [],
          toolCalls: [
            { name: 'web_search', result: LONG_RESULT },
            { name: 'read_url', result: '**Off Grid AI** · GitHub page body text' }
          ]
        }
      }
    ]
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-b' })

    await openCompletedWork()
    const tool = await screen.findByRole('button', { name: 'Searched the web, complete' })
    const answer = await screen.findByText('Here is what I found.')
    expect(tool.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(screen.queryByText(LONG_RESULT)).toBeNull()

    // One timeline explains the turn. Each full result stays behind its own disclosure.
    const markdownTool = await screen.findByRole('button', { name: 'Read web page, complete' })
    await user.click(tool)
    expect(await screen.findByText(LONG_RESULT)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    await user.click(markdownTool)
    const boldToolResult = await screen.findByText('Off Grid AI', { selector: 'strong' })
    expect(boldToolResult.tagName).toBe('STRONG')
    expect(boldToolResult.style.fontWeight).toBe('700')
  })

  it('says a page that could not be read was not read', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b'] = [
      {
        id: 1,
        role: 'assistant',
        content: 'The page is gone.',
        context: {
          unified: [],
          toolCalls: [{ name: 'read_url', result: 'Error: could not fetch — HTTP 404' }]
        }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-b' })

    await userEvent.click(await screen.findByRole('button', { name: 'Work failed' }))
    const row = await screen.findByRole('button', { name: 'Read web page, failed' })
    expect(row.textContent).toContain("Couldn't read the page.")
    expect(row.textContent).not.toContain('Read the selected web page.')
  })

  it('keeps a saved tool result closed until the user opens it', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b'] = [
      {
        id: 1,
        role: 'tool',
        content: LONG_RESULT,
        context: {
          unified: [],
          tool: { name: 'web_search', status: 'completed', durationMs: 1031 }
        }
      },
      {
        id: 2,
        role: 'tool',
        content: 'The selected page text.',
        context: {
          unified: [],
          tool: { name: 'read_url', status: 'completed', durationMs: 1696 }
        }
      }
    ]
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-b' })

    await openCompletedWork()
    const tool = await screen.findByRole('button', { name: 'Searched the web, complete' })
    expect(screen.queryByText(LONG_RESULT)).toBeNull()
    // Adjacent persisted tool messages are one assistant-turn timeline.
    expect(screen.getByTestId('chat-tool-timeline-1')).toBeTruthy()
    expect(screen.queryByTestId('chat-tool-timeline-2')).toBeNull()

    // The step's time sits on its row; its state is the row's checkpoint and accessible name.
    expect(tool.closest('[role="listitem"]')?.textContent).toContain('1031 ms')
    await user.click(tool)
    expect(await screen.findByText(LONG_RESULT)).toBeTruthy()
  })

  it('shows a synced thought and tool sequence as one timeline before its answer', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b'] = [
      { id: 1, role: 'user', content: 'Find the answer.' },
      { id: 2, role: 'assistant', content: '', context: { reasoning: 'First thought.' } },
      {
        id: 3,
        role: 'tool',
        content: 'First search result.',
        context: { tool: { name: 'web_search', durationMs: 945 } }
      },
      { id: 4, role: 'assistant', content: '', context: { reasoning: 'Second thought.' } },
      {
        id: 5,
        role: 'tool',
        content: 'Second search result.',
        context: { tool: { name: 'web_search', durationMs: 800 } }
      },
      {
        id: 6,
        role: 'assistant',
        content: 'The answer is ready.',
        context: { reasoning: 'Final thought.' }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-b' })

    await openCompletedWork()
    const answer = await screen.findByText('The answer is ready.')
    const timeline = screen.getByRole('list', { name: 'Thinking and tool calls' })
    expect(timeline.children).toHaveLength(5)
    expect(within(timeline).getAllByText('Reasoning')).toHaveLength(3)
    expect(screen.getAllByRole('button', { name: 'Searched the web, complete' })).toHaveLength(2)
    expect(timeline.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

    await userEvent.click(screen.getAllByRole('button', { name: 'Searched the web, complete' })[0]!)
    expect(await screen.findByText('First search result.')).toBeTruthy()

    cleanup()
    renderChat({ conversationId: 'conversation-b' })
    expect(await screen.findByText('The answer is ready.')).toBeTruthy()
    await openCompletedWork()
    expect(screen.getByRole('list', { name: 'Thinking and tool calls' }).children).toHaveLength(5)
  })

  it('keeps one timeline while a saved tool turn is still waiting for its answer', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b'] = [
      { id: 1, role: 'user', content: 'Find the answer.' },
      { id: 2, role: 'assistant', content: '', context: { reasoning: 'First thought.' } },
      {
        id: 3,
        role: 'tool',
        content: 'First search result.',
        context: { tool: { name: 'web_search', durationMs: 945 } }
      },
      { id: 4, role: 'assistant', content: '', context: { reasoning: 'Second thought.' } },
      {
        id: 5,
        role: 'tool',
        content: 'Second search result.',
        context: { tool: { name: 'read_url', durationMs: 800 } }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-b' })

    await openCompletedWork()
    const timeline = await screen.findByRole('list', { name: 'Thinking and tool calls' })
    expect(timeline.children).toHaveLength(4)
    expect(within(timeline).getAllByText('Reasoning')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Searched the web, complete' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Read web page, complete' })).toBeTruthy()
    expect(screen.queryByTestId('chat-tool-timeline-3')).toBeNull()

    cleanup()
    renderChat({ conversationId: 'conversation-b' })
    await openCompletedWork()
    expect(
      (await screen.findByRole('list', { name: 'Thinking and tool calls' })).children
    ).toHaveLength(4)
  })

  it('explains a persisted proposal run as one ordered customer timeline', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b'] = [
      {
        id: 1,
        role: 'assistant',
        content: 'Your proposal is ready for review.',
        context: {
          unified: [],
          toolCalls: [
            { name: 'list_folder', result: 'notes.md', status: 'completed' },
            { name: 'read_file', result: 'Private source material', status: 'completed' },
            {
              name: 'proposal_deck',
              arguments: '{"action":"save_skeleton"}',
              result: 'Slide plan saved.',
              status: 'completed'
            },
            { name: 'web_use', result: 'Research saved.', status: 'completed' },
            { name: 'generate_image', result: 'Image created.', status: 'completed' },
            { name: 'request_approval', result: '', status: 'cancelled' },
            { name: 'computer_use', result: 'Slides created.', status: 'completed' },
            { name: 'write_file', result: 'Deck saved.', status: 'completed' }
          ]
        }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-b' })

    await openCompletedWork()
    expect(
      await screen.findByRole('button', { name: 'Requested approval, needs attention' })
    ).toBeTruthy()
    const labels = [
      'Listed folder',
      'Read file',
      'Built slide plan',
      'Web Use',
      'Generated image',
      'Requested approval',
      'Computer Use',
      'Wrote file'
    ].map((label) => screen.getByText(label))
    for (let index = 1; index < labels.length; index += 1) {
      expect(
        labels[index - 1]!.compareDocumentPosition(labels[index]!) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).not.toBe(0)
    }
    expect(screen.getByText('Waiting for your attention.')).toBeTruthy()
  })

  it('renders assistant Markdown with visible document structure', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b'] = [
      {
        id: 1,
        role: 'assistant',
        content: '# Summary\n\n- **First item**\n- Second item\n\n> Important note',
        context: { unified: [] }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-b' })

    const heading = await screen.findByRole('heading', { name: 'Summary', level: 1 })
    const list = screen.getByRole('list')
    const strong = screen.getByText('First item')
    const quote = screen.getByText('Important note').closest('blockquote')
    expect(heading.className).toContain('text-base')
    expect(heading.className).toContain('font-bold')
    expect(heading.style.fontWeight).toBe('700')
    expect(list.className).toContain('list-disc')
    expect(list.style.listStyleType).toBe('disc')
    expect(strong.tagName).toBe('STRONG')
    expect(strong.className).toContain('font-bold')
    expect(strong.style.fontWeight).toBe('700')
    expect(quote?.className).toContain('border-l-2')
  })

  it('includes citation searches in the same work timeline', async () => {
    const boundary = new ChatBoundary()
    boundary.messages['conversation-b'] = [
      {
        id: 1,
        role: 'assistant',
        content: 'Answer.',
        context: {
          unified: [],
          toolCalls: [
            { name: 'search_memory', result: 'memory hits' },
            { name: 'search_replay', result: 'Replay hits' }
          ]
        }
      }
    ]
    installBoundary(boundary)
    renderChat({ conversationId: 'conversation-b' })

    await screen.findByText('Answer.')
    await openCompletedWork()
    expect(screen.getByRole('button', { name: 'Searched memory, complete' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Searched activity, complete' })).toBeTruthy()
  })

  it('keeps one live inline tool row and clears the old running label when it completes', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Look up the release status', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))

    boundary.emitToolStep(0, 'web_search')
    expect(await screen.findByRole('button', { name: 'Searching the web, running' })).toBeTruthy()
    expect(screen.getByText('Running web_search…')).toBeTruthy()

    boundary.emitToolResult(0, 'web_search', LONG_RESULT)
    const completed = await screen.findByRole('button', { name: 'Searched the web, complete' })
    await waitFor(() => expect(screen.queryByText('Running web_search…')).toBeNull())
    expect(screen.getAllByRole('button', { name: 'Searched the web, complete' })).toHaveLength(1)

    await user.click(completed)
    expect(await screen.findByText(LONG_RESULT)).toBeTruthy()

    boundary.emit(0, 'Here is the release status.')
    boundary.resolve(0, 'Here is the release status.')
  })

  it('answers a started task with "Task started." at once, not with the note for the model', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })
    await send('Open the calculator', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))

    const note =
      'Task reference: task-calculator. Computer Use started. Live progress and the final result will appear in this chat. Do not call computer_use again for this goal.'
    boundary.emitToolStep(0, 'computer_use')
    boundary.emitToolResult(0, 'computer_use', note, 'pending')
    boundary.emit(0, note)
    // The words of a reply being written come in one by one, each in its own element.
    const forTheModel = /Do not call computer_use|Task reference/
    await waitFor(() => expect(document.body.textContent).toContain('Task started.'))
    expect(document.body.textContent).not.toMatch(forTheModel)

    boundary.resolve(0, note, {
      toolCalls: [{ name: 'computer_use', result: note, status: 'pending' }],
      unified: []
    })
    await openCompletedWork()
    expect(screen.getAllByText('Task started.').length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toMatch(forTheModel)
  })

  it('shows a privacy-blocked Web Use result as needing attention', async () => {
    const boundary = new ChatBoundary()
    installBoundary(boundary)
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })

    await send('Continue the flight search', user)
    await waitFor(() => expect(boundary.calls).toHaveLength(1))

    const result =
      'It ran but could not be confirmed (Remote screen access is blocked for this model). Tell the user it needs their attention. Task reference: task-private-screen.'
    boundary.emitToolStep(0, 'web_use')
    boundary.emitToolResult(0, 'web_use', result, 'pending')
    boundary.resolve(0, result, {
      toolCalls: [{ name: 'web_use', result, status: 'pending' }],
      unified: []
    })

    await openCompletedWork()
    expect(await screen.findByRole('button', { name: 'Web Use, needs attention' })).toBeTruthy()
    expect(
      await screen.findByText(
        'It ran but could not be confirmed (Remote screen access is blocked for this model).'
      )
    ).toBeTruthy()
    expect(screen.queryByText(/Tell the user|Task reference/)).toBeNull()
  })
})
