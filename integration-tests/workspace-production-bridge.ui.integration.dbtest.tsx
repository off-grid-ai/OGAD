// @vitest-environment jsdom
/**
 * Renderer-to-main integration for the daily workspace spine. Electron itself and
 * the native model/vector runtimes are controlled boundaries; the production preload,
 * IPC handlers, React surfaces, repositories, SQLite, and artifact store stay real.
 */
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
// The DB Vitest config uses the classic JSX transform, which reads this binding at runtime.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  startFakeLlamaServer,
  type FakeLlamaServer
} from '../src/main/__tests__/harness/fake-llama-server'

interface IpcEvent {
  sender: {
    id: number
    send: (channel: string, payload: unknown) => void
    once: (channel: string, listener: () => void) => void
    removeListener: (channel: string, listener: () => void) => void
  }
}

type IpcHandler = (event: IpcEvent, ...args: unknown[]) => unknown
type IpcListener = (event: unknown, ...args: unknown[]) => void

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-workspace-bridge-'))
const previousUserData = process.env.OFFGRID_USER_DATA
const previousDataDir = process.env.OFFGRID_DATA_DIR
const bridge = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  mainListeners: new Map<string, IpcHandler>(),
  rendererListeners: new Map<string, Set<IpcListener>>()
}))

function emitToRenderer(channel: string, ...args: unknown[]): void {
  for (const listener of bridge.rendererListeners.get(channel) ?? []) listener({}, ...args)
}

const sender: IpcEvent['sender'] = {
  id: 1,
  send: (channel, payload) => emitToRenderer(channel, payload),
  once: () => undefined,
  removeListener: () => undefined
}
const event: IpcEvent = { sender }

vi.mock('electron', () => ({
  app: {
    getPath: () => PROFILE_DIR,
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.0.40',
    on: () => undefined
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => bridge.handlers.set(channel, handler),
    on: (channel: string, handler: IpcHandler) => bridge.mainListeners.set(channel, handler)
  },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => {
      const handler = bridge.handlers.get(channel)
      if (!handler) throw new Error(`No production IPC handler registered for ${channel}`)
      return handler(event, ...args)
    },
    send: (channel: string, ...args: unknown[]) => {
      bridge.mainListeners.get(channel)?.(event, ...args)
    },
    sendSync: () => false,
    on: (channel: string, listener: IpcListener) => {
      const listeners = bridge.rendererListeners.get(channel) ?? new Set<IpcListener>()
      listeners.add(listener)
      bridge.rendererListeners.set(channel, listeners)
    },
    removeListener: (channel: string, listener: IpcListener) => {
      bridge.rendererListeners.get(channel)?.delete(listener)
    },
    removeAllListeners: (channel: string) => bridge.rendererListeners.delete(channel)
  },
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) => {
      Object.defineProperty(window, name, { configurable: true, writable: true, value })
    }
  },
  BrowserWindow: {
    fromWebContents: () => undefined,
    getAllWindows: () => []
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  systemPreferences: {
    isTrustedAccessibilityClient: () => true,
    getMediaAccessStatus: () => 'granted'
  },
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  desktopCapturer: { getSources: async () => [] },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true })
  }
}))

vi.mock('@lancedb/lancedb', () => ({
  connect: async () => ({
    tableNames: async () => [],
    openTable: async () => {
      throw new Error('no vector table in this disposable profile')
    }
  })
}))

let fake: FakeLlamaServer
let MemoryChat: typeof import('../src/renderer/src/components/MemoryChat').MemoryChat
let ProjectsScreen: typeof import('../src/renderer/src/components/ProjectsScreen').ProjectsScreen
let TooltipProvider: typeof import('../src/renderer/src/components/ui/tooltip').TooltipProvider

async function bootProductionMain(): Promise<void> {
  bridge.handlers.clear()
  bridge.mainListeners.clear()
  const [{ setupIPC }, { setupRagIPC }, { registerTaskHistoryIpc }] = await Promise.all([
    import('../src/main/ipc'),
    import('../src/main/rag-ipc'),
    import('../src/main/tasks/task-history-ipc')
  ])
  setupIPC()
  setupRagIPC()
  registerTaskHistoryIpc()
}

function renderChat(target?: { conversationId?: string; projectId?: string }): void {
  render(
    <TooltipProvider>
      <MemoryChat openTarget={target} />
    </TooltipProvider>
  )
}

beforeAll(async () => {
  process.env.OFFGRID_USER_DATA = PROFILE_DIR
  process.env.OFFGRID_DATA_DIR = PROFILE_DIR
  fake = await startFakeLlamaServer()
  await bootProductionMain()
  await import('../src/preload/index')
  await window.api.setRemoteVisionServer({
    provider: 'custom',
    endpoint: `http://127.0.0.1:${fake.port}/v1`,
    model: 'integration-model'
  })
  ;({ MemoryChat } = await import('../src/renderer/src/components/MemoryChat'))
  ;({ ProjectsScreen } = await import('../src/renderer/src/components/ProjectsScreen'))
  ;({ TooltipProvider } = await import('../src/renderer/src/components/ui/tooltip'))
}, 30_000)

beforeEach(() => {
  ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
  globalThis.requestAnimationFrame = (callback: FrameRequestCallback): number => {
    callback(0)
    return 1
  }
})

afterEach(async () => {
  cleanup()
  // Background passes (follow-up suggestions) wait out the foreground grace and may still be queued
  // when a test ends; let them finish so the next test's model replies are its own.
  const { modalityQueue } = await import('../src/main/modality-queue/queue')
  const deadline = Date.now() + 20_000
  for (;;) {
    const { running, queued } = modalityQueue.getState()
    if ((!running.length && !queued.length) || Date.now() > deadline) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  fake.reset()
})

afterAll(async () => {
  const { getDB } = await import('../src/main/database')
  if (getDB().open) getDB().close()
  await fake.close()
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true })
  if (previousUserData === undefined) delete process.env.OFFGRID_USER_DATA
  else process.env.OFFGRID_USER_DATA = previousUserData
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
})

/**
 * The reply as the TRANSCRIPT shows it, not the copy in the history rail.
 *
 * The chat list shows each conversation's last message as a preview, so a reply is legitimately on
 * screen twice - once in its bubble and once in the rail - and a bare findByText throws "found multiple
 * elements" for a UI that is behaving correctly. Scoping to the transcript keeps the assertion about the
 * thing under test: the answer that came back through preload, IPC, the model socket and SQLite.
 *
 * The rail is the <aside> (role complementary), so anything outside it is transcript.
 */
async function inTranscript(text: string | RegExp): Promise<HTMLElement> {
  return waitFor(
    () => {
      const rail = screen.queryByRole('complementary')
      const shown = screen.getAllByText(text).filter((node) => !rail?.contains(node))
      expect(shown.length).toBeGreaterThan(0)
      return shown[0]!
    },
    { timeout: 5_000 }
  )
}

/** Follow-up suggestions are background passes: they wait out the 3 s foreground grace after a reply,
 *  and behind any background pass still queued. Tests that wait for several get a matching timeout. */
const SUGGESTION_TEST_TIMEOUT_MS = 60_000
const SUGGESTION_WAIT_MS = 15_000

describe('production workspace bridge', () => {
  it('sends a rendered chat turn through preload, IPC, the model socket, and SQLite', async () => {
    fake.enqueue(
      { content: 'The production bridge persisted this answer.' },
      { content: 'Check the saved answer' }
    )
    const user = userEvent.setup()
    renderChat()

    const composer = await screen.findByPlaceholderText(/^ask /i)
    fireEvent.change(composer, { target: { value: 'Prove the complete local chat path' } })
    await user.click(screen.getByRole('button', { name: /^send$/i }))

    expect(await inTranscript('The production bridge persisted this answer.')).toBeTruthy()
    const { getRagConversations, getRagMessages } = await import('../src/main/database')
    await waitFor(() => {
      const conversation = getRagConversations().find(
        ({ title }) => title === 'Prove the complete local chat path'
      )
      expect(conversation).toBeTruthy()
      expect(getRagMessages(conversation!.id).map(({ role, content }) => [role, content])).toEqual([
        ['user', 'Prove the complete local chat path'],
        ['assistant', 'The production bridge persisted this answer.']
      ])
    })
    expect(
      await screen.findByPlaceholderText('Check the saved answer (Tab)', undefined, {
        timeout: SUGGESTION_WAIT_MS
      })
    ).toBeTruthy()
    expect(fake.requests).toHaveLength(2)
  })

  it('reads model-written web URLs with wrappers and rejects an unsupported scheme', async () => {
    const requestedPaths: string[] = []
    const pageServer = http.createServer((request, response) => {
      const requestPath = request.url ?? ''
      requestedPaths.push(requestPath)
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end(
        requestPath === '/quoted'
          ? '<main>Quoted wrapper content</main>'
          : '<main>Angle wrapper content</main>'
      )
    })
    await new Promise<void>((resolve) => pageServer.listen(0, '127.0.0.1', resolve))
    const pageOrigin = `http://127.0.0.1:${(pageServer.address() as AddressInfo).port}`
    const user = userEvent.setup()

    try {
      fake.enqueue(
        {
          toolCalls: [
            { name: 'read_url', args: { url: `"${pageOrigin}/quoted"` } },
            { name: 'read_url', args: { url: `<${pageOrigin}/angled>` } },
            { name: 'read_url', args: { url: 'ftp://example.com' } }
          ]
        },
        { content: 'The supported pages were read and the unsupported URL was rejected.' }
      )
      renderChat()

      const composer = await screen.findByPlaceholderText(/^ask /i)
      await user.click(screen.getByRole('button', { name: 'New chat' }))
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Composer options' }), {
        button: 0,
        ctrlKey: false
      })
      if (screen.queryByRole('menuitem', { name: 'ConnectorsOff' })) {
        await user.click(screen.getByRole('menuitem', { name: 'ConnectorsOff' }))
      }
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
      fireEvent.change(composer, {
        target: { value: 'Read the supplied web addresses and reject unsupported URL schemes' }
      })
      await user.click(screen.getByRole('button', { name: /^send$/i }))
      expect(
        await inTranscript('The supported pages were read and the unsupported URL was rejected.')
      ).toBeTruthy()
      // The turn's last step (reading the unsupported URL) failed, so its work reads Work failed.
      await user.click(
        await screen.findByRole('button', { name: 'Work failed' }, { timeout: 5_000 })
      )

      const toolResults = await waitFor(() => {
        const results = screen.getAllByRole('button', {
          name: /^Read web page, (complete|failed)$/
        })
        expect(screen.getAllByRole('button', { name: 'Read web page, complete' })).toHaveLength(2)
        expect(screen.getAllByRole('button', { name: 'Read web page, failed' })).toHaveLength(1)
        return results
      })
      await user.click(toolResults[0]!)
      expect(await screen.findByText('Quoted wrapper content')).toBeTruthy()
      await user.click(toolResults[1]!)
      expect(await screen.findByText('Angle wrapper content')).toBeTruthy()
      await user.click(toolResults[2]!)
      await waitFor(() =>
        expect(toolResults[2]!.closest('[role="listitem"]')?.textContent).toContain(
          'Invalid URL: unsupported scheme ftp'
        )
      )
      expect(requestedPaths).toEqual(['/quoted', '/angled'])
    } finally {
      const composerOptions = screen.queryByRole('button', { name: 'Composer options' })
      if (composerOptions) {
        fireEvent.pointerDown(composerOptions, { button: 0, ctrlKey: false })
        const enabledConnectors = screen.queryByRole('menuitem', { name: 'ConnectorsOn' })
        if (enabledConnectors) await user.click(enabledConnectors)
        await user.keyboard('{Escape}')
      }
      await new Promise<void>((resolve, reject) =>
        pageServer.close((error) => (error ? reject(error) : resolve()))
      )
    }
  }, 15_000)

  it('shows the real memory-chat failure instead of a fabricated answer', async () => {
    // An unavailable model is tried again once (chat fallback policy): it fails both times here.
    const unavailable = {
      errorStatus: 503,
      errorBody: JSON.stringify({ error: { message: 'Memory model is unavailable.' } })
    }
    fake.enqueue(unavailable, unavailable)
    const user = userEvent.setup()
    renderChat()

    const composer = await screen.findByPlaceholderText(/^ask /i)
    await user.click(screen.getByRole('button', { name: 'New chat' }))
    fireEvent.change(composer, { target: { value: 'What did I work on today?' } })
    await user.click(screen.getByRole('button', { name: /^send$/i }))

    expect(await inTranscript(/Memory model is unavailable/)).toBeTruthy()
    expect(screen.queryByText('Sorry, I could not generate a response right now.')).toBeNull()
  })

  it('keeps a slow reply active past the former deadline until the user stops it', async () => {
    fake.enqueue({ content: 'This reply is still in progress.', hold: true })
    const user = userEvent.setup()
    renderChat()

    const composer = await screen.findByPlaceholderText(/^ask /i)
    await user.click(screen.getByRole('button', { name: 'New chat' }))
    fireEvent.change(composer, { target: { value: 'Keep working until I stop you' } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      fireEvent.click(screen.getByRole('button', { name: /^send$/i }))
      for (let i = 0; i < 30 && !screen.queryByText('This reply is still in progress.'); i++) {
        await vi.advanceTimersByTimeAsync(10)
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      expect(screen.getByText('This reply is still in progress.')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Stop generating' })).toBeTruthy()
      await vi.advanceTimersByTimeAsync(300_001)
    } finally {
      vi.useRealTimers()
    }

    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Stop generating' }))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Stop generating' })).toBeNull()
    })
    expect(await inTranscript('This reply is still in progress.')).toBeTruthy()
  })

  it(
    'shows and saves a compaction notice with its summary when the chat reaches 80% of its context',
    async () => {
      const longAnswer = `Stored answer ${'A'.repeat(54_000)}`
      const notes = {
        facts: ['The stored answer is long.'],
        done: [],
        open: [],
        goal: 'Start a long conversation.',
        leftOff: 'A long stored answer.'
      }
      const summary =
        '## Goal\nStart a long conversation.\n## Facts and preferences\n- The stored answer is long.\n## Where we left off\nA long stored answer.'
      fake.enqueue(
        { content: longAnswer },
        { content: 'Continue after the context fills' },
        { content: JSON.stringify(notes) },
        { content: 'The next answer still works.' },
        { content: 'Review the shorter conversation' }
      )
      const user = userEvent.setup()
      renderChat()

      const composer = await screen.findByPlaceholderText(/^ask /i)
      await user.click(screen.getByRole('button', { name: 'New chat' }))
      fireEvent.change(composer, { target: { value: 'Start a long conversation' } })
      await user.click(screen.getByRole('button', { name: /^send$/i }))
      expect(await inTranscript(longAnswer)).toBeTruthy()
      expect(
        await screen.findByPlaceholderText('Continue after the context fills (Tab)', undefined, {
          timeout: SUGGESTION_WAIT_MS
        })
      ).toBeTruthy()

      fireEvent.change(composer, { target: { value: 'Continue after the context fills' } })
      await user.click(screen.getByRole('button', { name: /^send$/i }))
      expect(await inTranscript('The next answer still works.')).toBeTruthy()
      expect(
        await screen.findByText('Compacted conversation to make room for more messages.')
      ).toBeTruthy()
      expect(
        await screen.findByPlaceholderText('Review the shorter conversation (Tab)', undefined, {
          timeout: SUGGESTION_WAIT_MS
        })
      ).toBeTruthy()
      expect(fake.requests[2]).toMatchObject({
        response_format: { json_schema: { name: 'conversation_summary' } }
      })
      const nextModelRequest = JSON.stringify(fake.requests[3])
      expect(nextModelRequest).toContain('Summary of the earlier conversation')
      expect(nextModelRequest).toContain('Start a long conversation.')
      expect(nextModelRequest).not.toContain(longAnswer)

      const { getRagConversations, getRagMessages } = await import('../src/main/database')
      const conversation = getRagConversations().find(
        ({ title }) => title === 'Start a long conversation'
      )
      expect(conversation).toBeTruthy()
      const notice = getRagMessages(conversation!.id).find(
        ({ content }) => content === '_Compacted_'
      )
      expect(notice).toBeTruthy()
      expect(JSON.parse(String(notice!.context))).toEqual({
        notice: true,
        compactionSummary: summary
      })
    },
    SUGGESTION_TEST_TIMEOUT_MS
  )

  it(
    'uses the same chat Thinking control for remote provider requests',
    async () => {
      const endpoint = `http://127.0.0.1:${fake.port}/v1`
      try {
        for (const provider of ['openrouter', 'ollama', 'lmstudio', 'ogad'] as const) {
          fake.reset()
          await window.api.setRemoteVisionServer({ provider, endpoint, model: 'integration-model' })
          // The thinking budget is each model's own: set it once this provider's model is active.
          await window.api.setLlmSettings({ reasoningBudget: 1024 })
          fake.enqueue(
            { content: `${provider} answered with Thinking on.` },
            { content: 'Try with Thinking off' },
            { content: `${provider} answered with Thinking off.` },
            { content: 'Compare both answers' }
          )
          const user = userEvent.setup()
          renderChat()
          const composer = await screen.findByPlaceholderText(/^ask /i)
          await user.click(screen.getByRole('button', { name: 'New chat' }))
          await user.click(screen.getByRole('button', { name: /^Thinking$/i }))
          fireEvent.change(composer, { target: { value: `Test ${provider} with Thinking on` } })
          await user.click(screen.getByRole('button', { name: /^send$/i }))
          expect(await inTranscript(`${provider} answered with Thinking on.`)).toBeTruthy()
          expect(
            await screen.findByPlaceholderText('Try with Thinking off (Tab)', undefined, {
              timeout: SUGGESTION_WAIT_MS
            })
          ).toBeTruthy()
          const onRequest = fake.requests[0]
          if (provider === 'openrouter') {
            expect(onRequest?.reasoning).toEqual({ max_tokens: 1024 })
          } else if (provider === 'ollama') {
            expect(onRequest?.reasoning_effort).toBe('low')
          } else {
            expect(onRequest?.chat_template_kwargs).toEqual({ enable_thinking: true })
            if (provider === 'ogad') expect(onRequest?.reasoning_budget_tokens).toBe(1024)
          }

          await user.click(screen.getByRole('button', { name: /^Thinking$/i }))
          fireEvent.change(composer, { target: { value: `Test ${provider} with Thinking off` } })
          await user.click(screen.getByRole('button', { name: /^send$/i }))
          expect(await inTranscript(`${provider} answered with Thinking off.`)).toBeTruthy()
          expect(
            await screen.findByPlaceholderText('Compare both answers (Tab)', undefined, {
              timeout: SUGGESTION_WAIT_MS
            })
          ).toBeTruthy()
          const offRequest = fake.requests[2]
          if (provider === 'openrouter') {
            expect(offRequest?.reasoning).toEqual({ effort: 'none' })
          } else if (provider === 'ollama') {
            expect(offRequest?.reasoning_effort).toBe('none')
          } else {
            expect(offRequest?.chat_template_kwargs).toEqual({ enable_thinking: false })
          }
          cleanup()
        }
      } finally {
        await window.api.setRemoteVisionServer({
          provider: 'custom',
          endpoint,
          model: 'integration-model'
        })
        await window.api.setLlmSettings({ reasoningBudget: 0 })
      }
    },
    SUGGESTION_TEST_TIMEOUT_MS
  )

  it('shows Gemini thinking and completes a signed reasoning tool round', async () => {
    const endpoint = `http://127.0.0.1:${fake.port}/v1`
    await window.api.setRemoteVisionServer({
      provider: 'openrouter',
      endpoint,
      model: 'integration-model'
    })
    const user = userEvent.setup()
    try {
      fake.enqueue(
        {
          reasoningDetails: [
            {
              type: 'reasoning.text',
              text: 'I will calculate this value.',
              signature: 'signed-gemini-reasoning',
              format: 'google-gemini-v1',
              index: 0
            }
          ],
          toolCalls: [{ name: 'calculator', args: { expression: '6*7' } }]
        },
        {
          requirePriorReasoningDetails: true,
          content: 'Gemini used the calculator and returned 42.'
        }
      )
      renderChat()

      const composer = await screen.findByPlaceholderText(/^ask /i)
      await user.click(screen.getByRole('button', { name: 'New chat' }))
      await user.click(screen.getByRole('button', { name: /^Thinking$/i }))
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Composer options' }), {
        button: 0,
        ctrlKey: false
      })
      if (screen.queryByRole('menuitem', { name: 'ConnectorsOff' })) {
        await user.click(screen.getByRole('menuitem', { name: 'ConnectorsOff' }))
      }
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
      fireEvent.change(composer, {
        target: { value: 'Use calculator to multiply six times seven' }
      })
      await user.click(screen.getByRole('button', { name: /^send$/i }))

      expect(await inTranscript('Gemini used the calculator and returned 42.')).toBeTruthy()
      await user.click(await screen.findByRole('button', { name: 'Work done' }, { timeout: 5_000 }))
      const timeline = screen.getByRole('list', { name: 'Thinking and tool calls' })
      expect(await within(timeline).findByText('I will calculate this value.')).toBeTruthy()
      expect(await screen.findByRole('button', { name: 'Calculator, complete' })).toBeTruthy()
    } finally {
      await window.api.setRemoteVisionServer({
        provider: 'custom',
        endpoint,
        model: 'integration-model'
      })
      const composerOptions = screen.queryByRole('button', { name: 'Composer options' })
      if (composerOptions) {
        fireEvent.pointerDown(composerOptions, { button: 0, ctrlKey: false })
        const enabledConnectors = screen.queryByRole('menuitem', { name: 'ConnectorsOn' })
        if (enabledConnectors) await user.click(enabledConnectors)
        await user.keyboard('{Escape}')
      }
    }
  })

  it('renders projects, chats, messages, and artifacts after the real database reopens', async () => {
    const api = window.api
    const projectId = await api.createProject!({ name: 'Reopened Workspace' })
    await api.createRagConversation('reopened-chat', 'Durable planning chat', projectId)
    await api.addRagMessage('reopened-chat', 'user', 'Keep this project context')
    await api.addRagMessage('reopened-chat', 'assistant', 'Context retained locally')
    await api.saveArtifact({
      kind: 'html',
      code: '<h1>Durable artifact</h1>',
      title: 'Durable artifact',
      conversationId: 'reopened-chat',
      projectId
    })

    const { getDB } = await import('../src/main/database')
    getDB().close()
    expect(getDB().open).toBe(true)

    render(<ProjectsScreen onOpenChat={() => undefined} />)
    expect(await screen.findByRole('button', { name: 'Reopened Workspace' })).toBeTruthy()
    expect(await screen.findByText('Durable planning chat')).toBeTruthy()
    expect(screen.getByText(/2 messages/)).toBeTruthy()

    await userEvent.setup().click(screen.getByRole('radio', { name: 'Artifacts' }))
    expect(await screen.findByText('Durable artifact')).toBeTruthy()

    cleanup()
    renderChat({ conversationId: 'reopened-chat' })
    expect(await inTranscript('Keep this project context')).toBeTruthy()
    expect(await inTranscript('Context retained locally')).toBeTruthy()
  })
})
