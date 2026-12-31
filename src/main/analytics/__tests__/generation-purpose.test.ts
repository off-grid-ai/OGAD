import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordAIRequest, setAIRequestObserver, withAIRequestPurpose } from '../../ai-request-log'
import type { AIRequestOutcome } from '../../ai-request-log'
import { runWithRemoteScreenTaskSession } from '../../actions/remote-screen-session'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))

/** What each text request says it was for, as the usage statistics see it. */
let seen: AIRequestOutcome[]

beforeEach(() => {
  seen = []
  setAIRequestObserver({ started: () => undefined, finished: (outcome) => seen.push(outcome) })
})
afterEach(() => setAIRequestObserver(undefined))

const ask = (): Promise<string> =>
  recordAIRequest(
    { modality: 'text', source: 'Test', request: { messages: [{ content: 'my secret words' }] } },
    async () => 'my secret reply'
  )

describe('what a text request was for', () => {
  it("tells chat, a computer task and the app's own work apart, with none of the words", async () => {
    await ask()
    await withAIRequestPurpose('chat', ask)
    await withAIRequestPurpose('chat', () =>
      runWithRemoteScreenTaskSession({ taskKind: 'web_use', activeServer: null } as never, ask)
    )
    expect(seen.map((outcome) => outcome.purpose)).toEqual(['background', 'chat', 'task'])
    expect(JSON.stringify(seen)).not.toContain('secret')
  })

  it('counts the reply, not the round that asked for a tool on the way to it', async () => {
    const round = (toolCalls: object[]): Promise<object> =>
      recordAIRequest({ modality: 'text', source: 'Test', request: {} }, async () => ({
        content: '',
        toolCalls
      }))
    await withAIRequestPurpose('chat', () => round([{ name: 'web_search' }]))
    await withAIRequestPurpose('chat', () => round([]))
    expect(seen.map((outcome) => outcome.purpose)).toEqual(['background', 'chat'])
  })
})
