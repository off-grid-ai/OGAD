import type { CdpEvent } from './electron-playwright-relay-protocol'

type DebuggerListener = (...args: [unknown, string, unknown, string?]) => void
type LifecycleEvent = 'destroyed' | 'render-process-gone' | 'unresponsive'

/** The debugger slice of a page the relay drives: Electron's WebContents.debugger, or a
 *  browser tab reached through the paired extension (extension-bridge/). */
export interface RelayDebugger {
  isAttached(): boolean
  attach(protocolVersion?: string): void
  detach(): void
  sendCommand(method: string, params?: unknown, sessionId?: string): Promise<unknown>
  on(event: 'message', listener: DebuggerListener): unknown
  once(event: 'detach', listener: () => void): unknown
  off(event: 'message', listener: DebuggerListener): unknown
  off(event: 'detach', listener: () => void): unknown
}

/** All the relay needs from a page. Electron's WebContents satisfies it as is. */
export interface RelayContents {
  readonly debugger: RelayDebugger
  isDestroyed(): boolean
  getTitle(): string
  getURL(): string
  once(event: LifecycleEvent, listener: () => void): unknown
  off(event: LifecycleEvent, listener: () => void): unknown
}

export interface RelayPage {
  id: number
  contents: RelayContents
}

export interface ElectronPlaywrightPageProvider {
  pages(): readonly RelayPage[]
  create(url: string): Promise<RelayPage>
  close(id: number): Promise<void>
}

export interface AttachedPage extends RelayPage {
  sessionId: string
  targetId: string
  childSessions: Set<string>
}

// Playwright requires every attached page target to name a browser context.
// All pages exposed by this relay belong to one journey-scoped default context.
const JOURNEY_BROWSER_CONTEXT_ID = 'offgrid-journey-context'

/** Own debugger attachment, target identity, and native listener cleanup. */
export class ElectronPlaywrightAttachments {
  private readonly attached = new Map<number, AttachedPage & { release: () => void }>()
  private readonly crashed = new Set<number>()
  /** Commands waiting on a child session (an iframe or worker target). When the target goes away,
   *  Electron never answers them, so they are failed at once instead of waiting out the timeout. */
  private readonly childWaiters = new Map<string, Set<(error: Error) => void>>()

  constructor(
    private readonly provider: ElectronPlaywrightPageProvider,
    private readonly publish: (event: CdpEvent) => Promise<void>,
    private readonly onFailure: (error: Error) => void
  ) {}

  pages(): RelayPage[] {
    return this.provider
      .pages()
      .filter((page) => !page.contents.isDestroyed() && !this.crashed.has(page.id))
  }

  async sync(): Promise<void> {
    const current = new Map(this.pages().map((page) => [page.id, page]))
    for (const page of current.values()) {
      if (!this.attached.has(page.id)) await this.attach(page)
    }
    for (const page of [...this.attached.values()]) {
      if (!current.has(page.id) || page.contents.isDestroyed()) this.detach(page.id)
    }
  }

  async attach(page: RelayPage): Promise<void> {
    if (page.contents.isDestroyed() || this.crashed.has(page.id) || this.attached.has(page.id))
      return
    const debuggerApi = page.contents.debugger
    const ownsDebugger = !debuggerApi.isAttached()
    if (ownsDebugger) debuggerApi.attach('1.3')
    let actualTargetId: string
    try {
      const target = (await debuggerApi.sendCommand('Target.getTargetInfo')) as {
        targetInfo?: { targetId?: unknown }
      }
      if (typeof target.targetInfo?.targetId !== 'string' || !target.targetInfo.targetId) {
        throw new Error('Electron debugger did not return a page target ID.')
      }
      actualTargetId = target.targetInfo.targetId
    } catch (error) {
      if (ownsDebugger && debuggerApi.isAttached()) debuggerApi.detach()
      throw error
    }
    const attached: AttachedPage & { release: () => void } = {
      ...page,
      sessionId: `offgrid-page-${page.id}`,
      targetId: actualTargetId,
      childSessions: new Set(),
      release: () => undefined
    }
    type DebuggerMessage = [unknown, string, unknown, string?]
    const onMessage = (...[_event, method, params, childSessionId]: DebuggerMessage): void => {
      const nestedId = nestedSession(method, params)
      if (method === 'Target.attachedToTarget' && nestedId) attached.childSessions.add(nestedId)
      if (method === 'Target.detachedFromTarget' && nestedId) {
        attached.childSessions.delete(nestedId)
        this.childGone(nestedId)
      }
      // Electron reports events from the attached WebContents with an empty
      // child session. Playwright needs those events on the synthetic page session.
      void this.publish({ sessionId: childSessionId || attached.sessionId, method, params }).catch(
        this.onFailure
      )
    }
    const onDestroyed = (): void => this.detach(page.id)
    const onDetached = (): void => this.detach(page.id)
    const onFailed = (): void => {
      this.crashed.add(page.id)
      this.detach(page.id)
    }
    debuggerApi.on('message', onMessage)
    debuggerApi.once('detach', onDetached)
    page.contents.once('destroyed', onDestroyed)
    page.contents.once('render-process-gone', onFailed)
    page.contents.once('unresponsive', onFailed)
    attached.release = () => {
      debuggerApi.off('message', onMessage)
      debuggerApi.off('detach', onDetached)
      page.contents.off('destroyed', onDestroyed)
      page.contents.off('render-process-gone', onFailed)
      page.contents.off('unresponsive', onFailed)
      if (ownsDebugger && debuggerApi.isAttached()) debuggerApi.detach()
    }
    this.attached.set(page.id, attached)
    try {
      await this.publish({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: attached.sessionId,
          targetInfo: this.info(attached),
          waitingForDebugger: false
        }
      })
    } catch (error) {
      this.detach(page.id)
      throw error
    }
  }

  detach(id: number): void {
    const page = this.attached.get(id)
    if (!page) return
    this.attached.delete(id)
    page.release()
    for (const child of page.childSessions) this.childGone(child)
    void this.publish({
      method: 'Target.detachedFromTarget',
      params: { sessionId: page.sessionId, targetId: page.targetId }
    }).catch(this.onFailure)
  }

  /** A page that stopped answering the debugger: treated like a crashed renderer, so every later command fails at
   *  once instead of each waiting out its own timeout. */
  markUnresponsive(id: number): void {
    if (!this.attached.has(id)) return
    this.crashed.add(id)
    this.detach(id)
  }

  /** Rejects when the child session detaches; call the returned cancel once the command settles. */
  untilChildGone(sessionId: string): { gone: Promise<never>; cancel: () => void } {
    let reject: (error: Error) => void = () => undefined
    const gone = new Promise<never>((_, fail) => {
      reject = fail
    })
    gone.catch(() => undefined)
    const waiters = this.childWaiters.get(sessionId) ?? new Set()
    waiters.add(reject)
    this.childWaiters.set(sessionId, waiters)
    return {
      gone,
      cancel: () => {
        waiters.delete(reject)
        if (!waiters.size) this.childWaiters.delete(sessionId)
      }
    }
  }

  private childGone(sessionId: string): void {
    const waiters = this.childWaiters.get(sessionId)
    if (!waiters) return
    this.childWaiters.delete(sessionId)
    for (const reject of waiters) reject(new Error(`Target closed: session ${sessionId} detached.`))
  }

  clear(): void {
    for (const page of [...this.attached.values()]) this.detach(page.id)
    this.crashed.clear()
  }

  forTarget(id: string): RelayPage | undefined {
    return this.pages().find((page) => this.targetId(page.id) === id)
  }

  forSession(id: string): AttachedPage | undefined {
    return [...this.attached.values()].find(
      (page) => page.sessionId === id || page.childSessions.has(id)
    )
  }

  /** Attachment order is the order Playwright receives page targets. */
  pageIndex(id: number): number {
    return [...this.attached.keys()].indexOf(id)
  }

  attachedPage(id: number): AttachedPage | undefined {
    return this.attached.get(id)
  }

  targetId(id: number): string {
    return this.attached.get(id)?.targetId ?? targetId(id)
  }

  info(page: RelayPage): Record<string, unknown> {
    const attached = this.attached.get(page.id)
    return {
      targetId: attached?.targetId ?? targetId(page.id),
      type: 'page',
      title: page.contents.getTitle(),
      url: page.contents.getURL() || 'about:blank',
      browserContextId: JOURNEY_BROWSER_CONTEXT_ID,
      attached: Boolean(attached),
      canAccessOpener: false
    }
  }
}

function targetId(id: number): string {
  return `offgrid-target-${id}`
}

function nestedSession(method: string, params: unknown): string | undefined {
  if (method !== 'Target.attachedToTarget' && method !== 'Target.detachedFromTarget')
    return undefined
  if (typeof params !== 'object' || params === null) return undefined
  const value = (params as { sessionId?: unknown }).sessionId
  return typeof value === 'string' ? value : undefined
}
