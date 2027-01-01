import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { saveRepliesBeforeClosing } from '../close-while-answering'
import { bindChatStream, endChatStream, takeChatStreamMessageId } from '../chat-stream-state'

class FakeWindow extends EventEmitter {
  visible = true
  gone = false
  hide = (): void => void (this.visible = false)
  isVisible = (): boolean => this.visible
  isDestroyed = (): boolean => this.gone
  close = (): void => {
    let kept = false
    this.emit('close', { preventDefault: () => (kept = true) })
    if (!kept) this.gone = true
  }
}

interface FakeApp {
  leaving: boolean
  quit: Mock
}

function open(lastWindow: boolean): { window: FakeWindow; app: FakeApp } {
  const window = new FakeWindow()
  const app: FakeApp = { leaving: false, quit: vi.fn() }
  saveRepliesBeforeClosing(window as never, {
    leaving: () => app.leaving,
    lastWindow: () => lastWindow,
    quit: app.quit
  })
  return { window, app }
}

const replySaved = (): void => {
  endChatStream('s')
  takeChatStreamMessageId('chat')
}

describe('closing the window', () => {
  afterEach(replySaved)

  it('closes at once when nothing is being written', () => {
    const { window, app } = open(true)
    window.close()
    expect(window.gone).toBe(true)
    expect(app.quit).not.toHaveBeenCalled()
  })

  it('keeps the last window, out of sight, until quitting has saved the reply', () => {
    bindChatStream('s', 'chat')
    const { window, app } = open(true)
    window.close()
    expect([window.gone, window.visible]).toEqual([false, false])
    expect(app.quit).toHaveBeenCalledOnce()
    app.leaving = true // the app has saved what it could and closes its windows
    window.close()
    expect(window.gone).toBe(true)
  })

  it('with another window open, closes when the reply is saved and the app stays', async () => {
    bindChatStream('s', 'chat')
    const { window, app } = open(false)
    window.close()
    expect(window.gone).toBe(false)
    replySaved()
    await vi.waitFor(() => expect(window.gone).toBe(true))
    expect(app.quit).not.toHaveBeenCalled()
  })

  it('stays when it was opened again before the reply ended', async () => {
    bindChatStream('s', 'chat')
    const { window } = open(false)
    window.close()
    window.visible = true
    replySaved()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(window.gone).toBe(false)
  })
})
