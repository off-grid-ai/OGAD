/**
 * The chat tool's engine path (R1 box 13): a gated mutation becomes a
 * durable Action through the injected actions port, reads stay inline, and
 * Chat remains the single source owner even while Pro's approval hook is active.
 */
import { describe, expect, it, vi } from 'vitest'
import type { TickOutcome } from '@offgrid/use'

vi.mock('electron', () => ({ shell: { openExternal: vi.fn() } }))
import { startTabFromActionArgs } from '../../browser/browser-start-tab'
import { runTool, type ToolContext, type ToolResult } from '../../tools'

import { NativeActionToolExtension, type ActionsPort } from '../nativeActionToolExtension'
import {
  actionTypeForTool,
  NATIVE_TOOL_SPECS,
  TOOL_ACTION_TYPES
} from '../nativeActionToolExtension-logic'

function makePort(
  overrides: Partial<ActionsPort> = {}
): ActionsPort & { proposed: unknown[]; proposalMeta: unknown[] } {
  const proposed: unknown[] = []
  const proposalMeta: unknown[] = []
  return {
    proposed,
    proposalMeta,
    async propose(input, meta) {
      proposed.push(input)
      proposalMeta.push(meta)
      return { accepted: true, id: 'act_1', deduped: false }
    },
    async waitForOutcome() {
      return {
        id: 'act_1',
        outcome: 'done',
        record: { attemptLog: [] }
      } as unknown as TickOutcome
    },
    whenParked: () => new Promise<void>(() => {}),
    kick: () => {},
    ...overrides
  }
}

const run = vi.fn(async () => ({ ok: true as const, result: { id: 'r1' } }))
const proEntitled = (): boolean => true

// Pin darwin: these assert the full macOS tool set (messages_send, the inline
// reads, etc.). Without it the extension defaults to process.platform, and on
// a Linux CI runner exposes only open_url.
const makeExtension = (actions?: ActionsPort): NativeActionToolExtension =>
  new NativeActionToolExtension({ run, taskUseEnabled: proEntitled, actions }, 'darwin')

describe('the tool-to-action-type map', () => {
  it('covers exactly the mutating tools', () => {
    expect(Object.keys(TOOL_ACTION_TYPES).sort()).toEqual([
      'calendar_create_event',
      'computer_use',
      'mail_send',
      'messages_send',
      'reminders_create',
      'web_use'
    ])
    expect(actionTypeForTool('reminders_create')).toBe('reminder')
    expect(actionTypeForTool('web_use')).toBe('web_use')
    expect(actionTypeForTool('computer_use')).toBe('computer_use')
    expect(actionTypeForTool('calendar_list_events')).toBeUndefined()
  })
})

describe('the spec table', () => {
  it('every spec produces a title, mapped args, and a formatted result', () => {
    const sample = {
      title: 'x',
      start: 's',
      end: 'e',
      query: 'q',
      to: 't',
      text: 'm',
      url: 'u'
    }
    for (const spec of NATIVE_TOOL_SPECS) {
      expect(typeof spec.title(sample)).toBe('string')
      expect(spec.title(sample).length).toBeGreaterThan(0)
      expect(typeof spec.buildArgs(sample)).toBe('object')
      expect(typeof spec.formatResult({ id: 'r1' })).toBe('string')
    }
    // Only the engine-routed (mutating) specs must format an undefined
    // result - the engine reports outcomes, not helper payloads.
    for (const name of Object.keys(TOOL_ACTION_TYPES)) {
      const spec = NATIVE_TOOL_SPECS.find((s) => s.name === name)
      expect(typeof spec?.formatResult(undefined)).toBe('string')
    }
  })

  it('the extension exposes its schemas and system hint', () => {
    const extension = makeExtension(makePort())
    expect(extension.schemas()).toHaveLength(NATIVE_TOOL_SPECS.length)
    const names = extension
      .schemas()
      .map((schema) => (schema as { function: { name: string } }).function.name)
    expect(names).toContain('web_use')
    expect(names).toContain('computer_use')
    expect(extension.systemHint()).toMatch(/act on the user's Mac/)
    expect(extension.canHandle('reminders_create')).toBe(true)
  })
})

describe('the engine path', () => {
  describe.each(['execute', 'runTool'] as const)('%s context restrictions', (path) => {
    it.each<{
      label: string
      context?: ToolContext
      webAllowed: boolean
      computerAllowed: boolean
    }>([
      { label: 'no context', webAllowed: true, computerAllowed: true },
      {
        label: 'desktop',
        context: { origin: 'desktop' },
        webAllowed: true,
        computerAllowed: true
      },
      {
        label: 'startTab only',
        context: { startTab: { browserId: 'chrome-1', tabId: 42 } },
        webAllowed: true,
        computerAllowed: false
      },
      {
        label: 'bridge with acting false',
        context: { origin: 'bridge', acting: false },
        webAllowed: false,
        computerAllowed: false
      },
      {
        label: 'bridge with acting true',
        context: { origin: 'bridge', acting: true },
        webAllowed: true,
        computerAllowed: false
      }
    ])('$label', async ({ context, webAllowed, computerAllowed }) => {
      const port = makePort()
      const extension = makeExtension(port)
      const execute = vi.spyOn(extension, 'execute')
      const dispatch = (name: string): Promise<string | ToolResult> =>
        path === 'execute'
          ? extension.execute(name, { goal: 'Fill this page' }, context)
          : runTool(name, { goal: 'Fill this page' }, context ?? {}, [extension], 'unrestricted')

      expect(await dispatch('web_use')).toMatchObject({
        status: webAllowed ? 'pending' : 'failed',
        authoritative: true,
        ...(!webAllowed ? { text: 'Error: tool_unavailable' } : {})
      })
      expect(await dispatch('computer_use')).toMatchObject({
        status: computerAllowed ? 'pending' : 'failed',
        authoritative: true,
        ...(!computerAllowed ? { text: expect.stringMatching(/Use web_use/) } : {})
      })
      expect(port.proposed).toHaveLength(Number(webAllowed) + Number(computerAllowed))
      if (path === 'runTool') {
        expect(execute).toHaveBeenCalledTimes(Number(webAllowed) + Number(computerAllowed))
      }
      if (webAllowed && context?.startTab) {
        expect(startTabFromActionArgs((port.proposed[0] as { args: unknown }).args)).toEqual(
          context.startTab
        )
      }
    })
  })

  it("reports the accepted task's id, and carries only the bridge's tab for a web task", async () => {
    // Review findings: the bridge searched history for the id, and one tab offer served a whole
    // browser. Now the id comes back with the result and the tab travels inside the task.
    const port = makePort()
    const extension = new NativeActionToolExtension(
      { run, taskUseEnabled: proEntitled, actions: port },
      'darwin'
    )
    const result = await extension.execute(
      'web_use',
      // A start tab written by the model is never kept.
      { goal: 'Check the order page', __offgridStartBrowserId: 'other', __offgridStartTabId: 5 },
      {
        origin: 'bridge',
        acting: true,
        conversationId: 'browser:chrome-1',
        startTab: { browserId: 'chrome-1', tabId: 42 }
      }
    )
    expect(result).toMatchObject({ status: 'pending', taskId: 'act_1' })
    expect(startTabFromActionArgs((port.proposed[0] as { args: unknown }).args)).toEqual({
      browserId: 'chrome-1',
      tabId: 42
    })
    const computer = await extension.execute(
      'computer_use',
      { goal: 'Open Notes' },
      {
        origin: 'bridge',
        acting: true,
        conversationId: 'browser:chrome-1',
        startTab: { browserId: 'chrome-1', tabId: 42 }
      }
    )
    expect(computer).toMatchObject({ status: 'failed', authoritative: true })
    expect(computer).toMatchObject({ text: expect.stringMatching(/Use web_use/) })
    expect(port.proposed).toHaveLength(1)
  })

  it('starts the exact Web Use brief selected by the Chat model without a second gate', async () => {
    const port = makePort()
    const extension = new NativeActionToolExtension(
      { run, taskUseEnabled: proEntitled, actions: port },
      'darwin'
    )

    await extension.execute(
      'web_use',
      {
        goal: 'Open the release page and stop when version 4.2 is visible.',
        url: 'https://example.test/releases'
      },
      { conversationId: 'chat-release', userQuery: 'Show me version 4.2 on the release page' }
    )

    expect(port.proposed[0]).toMatchObject({
      intent: 'Open the release page and stop when version 4.2 is visible.',
      args: {
        goal: 'Current user request (authoritative):\nShow me version 4.2 on the release page\n\nStructured task summary:\nOpen the release page and stop when version 4.2 is visible.',
        url: 'https://example.test/releases'
      }
    })
  })

  it.each([
    ['web_use', { goal: 'Review the release page' }],
    ['computer_use', { goal: 'Open Notes' }]
  ] as const)('returns as soon as the durable %s task starts', async (name, args) => {
    const waitForOutcome = vi.fn(() => new Promise<TickOutcome | undefined>(() => {}))
    const whenParked = vi.fn(() => new Promise<void>(() => {}))
    const kick = vi.fn()
    const port = makePort({ waitForOutcome, whenParked, kick })
    const extension = makeExtension(port)

    const reply = await extension.execute(name, args)

    expect(reply).toMatchObject({
      text: expect.stringMatching(/Live progress and the final result will appear in this chat/),
      status: 'pending',
      authoritative: true
    })
    expect(kick).toHaveBeenCalledOnce()
    expect(waitForOutcome).not.toHaveBeenCalled()
    expect(whenParked).not.toHaveBeenCalled()
  })

  it('dedupes repeated companion task calls without dropping launch identity', async () => {
    const port = makePort()
    const extension = makeExtension(port)
    const context = {
      conversationId: 'mobile-chat',
      taskLaunch: { launchId: 'launch-1', requestingDeviceId: 'phone-1' }
    }

    await extension.execute('web_use', { goal: 'Open example.com' }, context)
    await extension.execute(
      'web_use',
      { goal: 'Open example.com' },
      {
        ...context,
        taskLaunch: { ...context.taskLaunch, launchId: 'launch-2' }
      }
    )

    expect(port.proposalMeta[0]).toMatchObject({
      idempotencyKey: expect.stringMatching(/^web_use:/)
    })
    expect(port.proposalMeta[1]).toMatchObject({
      idempotencyKey: expect.stringMatching(/^web_use:/)
    })
    expect((port.proposalMeta[0] as { idempotencyKey: string }).idempotencyKey).toBe(
      (port.proposalMeta[1] as { idempotencyKey: string }).idempotencyKey
    )
    expect(port.proposed).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({ __offgridTaskLaunchId: 'launch-1' })
      }),
      expect.objectContaining({
        args: expect.objectContaining({ __offgridTaskLaunchId: 'launch-2' })
      })
    ])
  })

  it('a mutation becomes a durable Action with the mapped type, intent, and risk', async () => {
    run.mockClear()
    const port = makePort()
    const extension = makeExtension(port)
    const reply = await extension.execute('reminders_create', { title: 'Send the deck' })
    expect(port.proposed[0]).toMatchObject({
      type: 'reminder',
      intent: 'Create the reminder "Send the deck"',
      args: { title: 'Send the deck' },
      risk: 'mutate'
    })
    expect(reply).toBe('Created the reminder.')
    expect(run).not.toHaveBeenCalled()
  })

  it('runs contacts_search then messages_send from Chat without an approval copy', async () => {
    const nativeRun = vi.fn(async (command) =>
      command.command === 'contacts.search'
        ? { ok: true as const, result: [{ name: 'Ali', phone: '+15551111' }] }
        : { ok: true as const, result: undefined }
    )
    const port = makePort()
    const extension = new NativeActionToolExtension(
      {
        run: nativeRun,
        taskUseEnabled: proEntitled,
        actions: port
      },
      'darwin'
    )

    const contact = await extension.execute(
      'contacts_search',
      { query: 'Ali' },
      { conversationId: 'chat-ali', userQuery: 'Tell Ali I am on my way' }
    )
    expect(contact).toContain('+15551111')
    const sent = await extension.execute(
      'messages_send',
      { to: '+15551111', text: 'I am on my way' },
      { conversationId: 'chat-ali', userQuery: 'Tell Ali I am on my way' }
    )

    expect(port.proposed).toEqual([
      expect.objectContaining({
        type: 'message',
        args: { to: '+15551111', text: 'I am on my way' }
      })
    ])
    expect(port.proposalMeta).toEqual([{ source: 'chat', sourceRef: 'chat-ali' }])
    expect(sent).toBe('Sent the message.')
    expect(sent).not.toMatch(/queued|approval/i)
  })

  it('a read runs inline and never touches the engine', async () => {
    run.mockClear()
    const port = makePort()
    const extension = makeExtension(port)
    await extension.execute('reminders_list', {})
    expect(port.proposed).toEqual([])
    expect(run).toHaveBeenCalledWith({ command: 'reminders.list', args: {} })
  })

  it('navigation (open_url) also stays inline', async () => {
    run.mockClear()
    const port = makePort()
    const extension = makeExtension(port)
    await extension.execute('open_url', { url: 'https://x.test' })
    expect(port.proposed).toEqual([])
    expect(run).toHaveBeenCalled()
  })

  it('does not claim a Chat action needs approval if the engine parks unexpectedly', async () => {
    const port = makePort({
      waitForOutcome: () => new Promise(() => {}),
      whenParked: async () => {}
    })
    const extension = makeExtension(port)
    const reply = await extension.execute('messages_send', { to: 'x@y.z', text: 'hi' })
    expect(reply).toMatch(/No approval was created/)
  })

  it('a deduped proposal says it is already in flight', async () => {
    const port = makePort({
      propose: async () => ({ accepted: true, id: 'act_1', deduped: true })
    })
    const extension = makeExtension(port)
    const reply = await extension.execute('reminders_create', { title: 'x' })
    expect(reply).toMatch(/already in flight/)
  })

  it('a refused proposal surfaces the reason', async () => {
    const port = makePort({
      propose: async () => ({ accepted: false, reason: 'no handler' })
    })
    const extension = makeExtension(port)
    const reply = await extension.execute('reminders_create', { title: 'x' })
    expect(reply).toMatch(/refused: no handler/)
  })

  it('rejected and needs_help outcomes report honestly', async () => {
    const rejected = makeExtension(
      makePort({
        waitForOutcome: async () =>
          ({
            id: 'act_1',
            outcome: 'rejected',
            record: { attemptLog: [] }
          }) as unknown as TickOutcome
      })
    )
    expect(await rejected.execute('mail_send', { to: 'a@b.c' })).toMatch(/declined/)

    const needsHelp = makeExtension(
      makePort({
        waitForOutcome: async () =>
          ({
            id: 'act_1',
            outcome: 'needs_help',
            record: {
              attemptLog: [{ rail: 'semantic', at: 1, outcome: 'timeout', detail: 'no answer' }]
            }
          }) as unknown as TickOutcome
      })
    )
    expect(await needsHelp.execute('mail_send', { to: 'a@b.c' })).toMatch(/no answer/)
  })

  it('edited and poisoned outcomes report honestly too', async () => {
    const edited = makeExtension(
      makePort({
        waitForOutcome: async () =>
          ({ id: 'act_1', outcome: 'edited', record: { attemptLog: [] } }) as unknown as TickOutcome
      })
    )
    expect(await edited.execute('reminders_create', { title: 'x' })).toMatch(/editing/)

    const poisoned = makeExtension(
      makePort({
        waitForOutcome: async () =>
          ({ id: 'act_1', outcome: 'poisoned', error: 'bad body' }) as unknown as TickOutcome
      })
    )
    expect(await poisoned.execute('reminders_create', { title: 'x' })).toMatch(/bad body/)

    const helpNoDetail = makeExtension(
      makePort({
        waitForOutcome: async () =>
          ({
            id: 'act_1',
            outcome: 'needs_help',
            record: { attemptLog: [{ rail: 'semantic', at: 1, outcome: 'error' }] }
          }) as unknown as TickOutcome
      })
    )
    expect(await helpNoDetail.execute('reminders_create', { title: 'x' })).toMatch(
      /needs their attention/
    )
  })

  it('a Chat mutation uses the durable engine', async () => {
    run.mockClear()
    const port = makePort()
    const extension = makeExtension(port)
    const reply = await extension.execute('reminders_create', { title: 'x' })
    expect(port.proposed).toHaveLength(1)
    expect(reply).toBe('Created the reminder.')
  })

  it('fails honestly without an engine', async () => {
    run.mockClear()
    const extension = new NativeActionToolExtension({ run, taskUseEnabled: proEntitled }, 'darwin')
    const reply = await extension.execute('reminders_create', { title: 'x' })
    expect(reply).toMatch(/on-device action engine/)
    expect(run).not.toHaveBeenCalled()
  })

  it('web_use becomes a browser-rail Action with the goal as its intent', async () => {
    run.mockClear()
    const port = makePort()
    const extension = makeExtension(port)
    const reply = await extension.execute('web_use', {
      goal: 'check in for my flight',
      url: 'https://air.test'
    })
    expect(port.proposed[0]).toMatchObject({
      type: 'web_use',
      intent: 'check in for my flight',
      args: {
        goal: 'Structured task summary:\ncheck in for my flight',
        url: 'https://air.test'
      },
      risk: 'mutate'
    })
    expect(run).not.toHaveBeenCalled()
    expect(reply).toMatchObject({
      text: expect.stringContaining('Task reference: act_1.'),
      authoritative: true
    })
  })

  it('links a Web Use action to the chat journey', async () => {
    const port = makePort()
    const extension = makeExtension(port)

    await extension.execute(
      'web_use',
      { goal: 'check in for my flight' },
      { conversationId: 'chat-journey-1', userQuery: 'Check me in' }
    )

    expect(port.proposalMeta).toEqual([{ source: 'chat', sourceRef: 'chat-journey-1' }])
  })

  it('web_use uses the durable engine instead of a connector', async () => {
    run.mockClear()
    const port = makePort()
    const extension = makeExtension(port)
    await extension.execute('web_use', { goal: 'order lunch' })
    expect(port.proposed).toHaveLength(1)
  })

  it('web_use refuses cleanly when no engine is wired, rather than falling to a connector', async () => {
    const extension = new NativeActionToolExtension({ run, taskUseEnabled: proEntitled }, 'darwin')
    const reply = await extension.execute('web_use', { goal: 'x' })
    expect(reply).toMatchObject({
      text: expect.stringMatching(/on-device action engine/),
      authoritative: true
    })
  })

  it('computer_use becomes a vision-rail Action with the goal as its intent', async () => {
    run.mockClear()
    const port = makePort()
    const extension = makeExtension(port)
    const reply = await extension.execute('computer_use', { goal: 'share the deck in WhatsApp' })
    expect(port.proposed[0]).toMatchObject({
      type: 'computer_use',
      intent: 'share the deck in WhatsApp',
      args: { goal: 'Structured task summary:\nshare the deck in WhatsApp' },
      risk: 'mutate'
    })
    expect(run).not.toHaveBeenCalled()
    expect(reply).toMatchObject({
      text: expect.stringContaining('Task reference: act_1.'),
      authoritative: true
    })
  })

  it('computer_use uses the durable engine', async () => {
    run.mockClear()
    const port = makePort()
    const extension = makeExtension(port)
    await extension.execute('computer_use', { goal: 'x' })
    expect(port.proposed).toHaveLength(1)
  })
})
