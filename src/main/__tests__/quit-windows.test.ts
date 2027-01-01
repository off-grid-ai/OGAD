import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { hideWindowsForQuit } from '../quit-windows'

const platform = process.platform

class FakeWindow extends EventEmitter {
  visible = true
  fullScreen = false
  gone = false
  isDestroyed = (): boolean => this.gone
  isFullScreen = (): boolean => this.fullScreen
  setFullScreen = (): void => {
    this.fullScreen = false
  }
  hide = (): void => {
    if (this.gone) throw new Error('Object has been destroyed')
    this.visible = false
    this.emit('hide')
  }
  show = (): void => {
    this.visible = true
    this.emit('show')
  }
}

describe('the windows when the app quits', () => {
  afterEach(() => Object.defineProperty(process, 'platform', { value: platform }))

  it('all go out of sight at once, and a closed one is left alone', () => {
    const [main, popup, closed] = [new FakeWindow(), new FakeWindow(), new FakeWindow()]
    closed.gone = true
    hideWindowsForQuit(new EventEmitter() as never, [main, closed, popup] as never)
    expect([main.visible, popup.visible]).toEqual([false, false])
  })

  it('stay away when hiding the app shows the companion, old or new', () => {
    const app = new EventEmitter()
    const [main, companion, late] = [new FakeWindow(), new FakeWindow(), new FakeWindow()]
    companion.visible = false
    main.on('hide', () => companion.show())
    hideWindowsForQuit(app as never, [main, companion] as never)
    app.emit('browser-window-created', {}, late)
    late.show()
    expect([companion.visible, late.visible]).toEqual([false, false])
  })

  it('on a Mac, a full-screen window leaves full screen first', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    const window = new FakeWindow()
    window.fullScreen = true
    hideWindowsForQuit(new EventEmitter() as never, [window] as never)
    expect([window.fullScreen, window.visible]).toEqual([false, true])
    window.emit('leave-full-screen')
    expect(window.visible).toBe(false)
  })
})
