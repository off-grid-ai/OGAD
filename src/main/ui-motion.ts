import { app, BrowserWindow, ipcMain, type WebContents } from 'electron'
import {
  emulatedReducedMotion,
  isMotionPreference,
  UI_MOTION_CHANNEL,
  type MotionPreference
} from '../shared/ui-motion'

// Settings > UI > Animations reaches every app window as its prefers-reduced-motion. Emulating
// the media feature is the one place CSS, matchMedia listeners and motion/react all read, so no
// component has to know about the setting. The in-app browser's pages are not app windows and
// keep the user's OS answer.

let preference: MotionPreference = 'system'

async function applyTo(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) return
  const value = emulatedReducedMotion(preference)
  // Following the OS needs no override, so a window never touched stays untouched.
  if (!value && !contents.debugger.isAttached()) return
  try {
    if (!contents.debugger.isAttached()) contents.debugger.attach('1.3')
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }]
    })
  } catch (error) {
    console.warn('[ui-motion] could not apply the animations setting to a window', error)
  }
}

function applyToWindow(win: BrowserWindow): void {
  void applyTo(win.webContents)
}

export function setupUiMotionIpc(): void {
  ipcMain.on(UI_MOTION_CHANNEL, (_event, value: unknown) => {
    if (!isMotionPreference(value) || value === preference) return
    preference = value
    for (const win of BrowserWindow.getAllWindows()) applyToWindow(win)
  })
  // Windows opened later (dictation, clip popup) start with the current choice. Nothing to do
  // while it follows the OS, which every window already does.
  app.on('browser-window-created', (_event, win) => {
    if (preference !== 'system') applyToWindow(win)
  })
}
