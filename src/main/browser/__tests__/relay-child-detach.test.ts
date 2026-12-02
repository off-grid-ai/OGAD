import { describe, expect, it } from 'vitest'
import { ElectronPlaywrightAttachments, type RelayPage } from '../electron-playwright-attachments'

type Listener = (...args: [unknown, string, unknown, string?]) => void

/** A page whose debugger answers Target.getTargetInfo and never answers anything else. */
function hangingPage(): { page: RelayPage; emit: (method: string, params: unknown) => void } {
  const listeners = new Set<Listener>()
  let attached = false
  const page: RelayPage = {
    id: 7,
    contents: {
      debugger: {
        isAttached: () => attached,
        attach: () => void (attached = true),
        detach: () => void (attached = false),
        sendCommand: (method: string) =>
          method === 'Target.getTargetInfo'
            ? Promise.resolve({ targetInfo: { targetId: 'T7' } })
            : new Promise(() => undefined),
        on: (_event: 'message', listener: Listener) => listeners.add(listener),
        once: () => undefined,
        off: (_event: string, listener: Listener) => listeners.delete(listener)
      },
      isDestroyed: () => false,
      getTitle: () => 'Shop',
      getURL: () => 'https://shop.example.test/',
      once: () => undefined,
      off: () => undefined
    }
  }
  return { page, emit: (method, params) => listeners.forEach((l) => l({}, method, params, undefined)) }
}

describe('child sessions under the Playwright relay', () => {
  it('fails a command on an iframe session as soon as the iframe detaches', async () => {
    const { page, emit } = hangingPage()
    const attachments = new ElectronPlaywrightAttachments(
      { pages: () => [page], create: async () => page, close: async () => undefined },
      async () => undefined,
      () => undefined
    )
    await attachments.sync()
    emit('Target.attachedToTarget', { sessionId: 'child-1', targetInfo: { type: 'iframe' } })
    expect(attachments.forSession('child-1')?.id).toBe(7)

    const watch = attachments.untilChildGone('child-1')
    const command = Promise.race([page.contents.debugger.sendCommand('Page.enable', {}, 'child-1'), watch.gone])
    emit('Target.detachedFromTarget', { sessionId: 'child-1' })

    await expect(command).rejects.toThrow(/Target closed/)
    expect(attachments.forSession('child-1')).toBeUndefined()
  })

  it('fails pending child commands when the whole page detaches', async () => {
    const { page, emit } = hangingPage()
    const attachments = new ElectronPlaywrightAttachments(
      { pages: () => [page], create: async () => page, close: async () => undefined },
      async () => undefined,
      () => undefined
    )
    await attachments.sync()
    emit('Target.attachedToTarget', { sessionId: 'child-2', targetInfo: { type: 'iframe' } })
    const watch = attachments.untilChildGone('child-2')
    attachments.detach(7)
    await expect(watch.gone).rejects.toThrow(/Target closed/)
  })

  it('drops a page that stopped answering, so later commands fail at once', async () => {
    const { page } = hangingPage()
    const published: string[] = []
    const attachments = new ElectronPlaywrightAttachments(
      { pages: () => [page], create: async () => page, close: async () => undefined },
      async (e) => void published.push(e.method ?? ''),
      () => undefined
    )
    await attachments.sync()
    attachments.markUnresponsive(7)
    expect(attachments.forSession('offgrid-page-7')).toBeUndefined()
    expect(attachments.pages()).toEqual([])
    expect(published).toContain('Target.detachedFromTarget')
  })
})
