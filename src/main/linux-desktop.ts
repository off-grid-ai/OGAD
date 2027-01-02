import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { resourceFile } from './runtime-env'
import type { Result } from 'get-windows'

type FocusedWindow = Pick<Result, 'id' | 'title' | 'owner' | 'bounds'> & {
  token?: string
  url?: string
}

const execFileAsync = promisify(execFile)
const EXTENSION = 'offgrid-capture@getoffgridai.co'

export function isWaylandSession(): boolean {
  return (
    process.platform === 'linux' &&
    (process.env['XDG_SESSION_TYPE'] === 'wayland' ||
      (process.env['XDG_SESSION_TYPE'] !== 'x11' && !!process.env['WAYLAND_DISPLAY']))
  )
}

function nativeDirectory(): string {
  const helper = resourceFile('linux-desktop/desktop.py')
  if (!helper) throw new Error('The Linux desktop helper is missing from this installation.')
  return path.dirname(helper)
}

async function desktopCall<T>(operation: string, argument?: string | string[]): Promise<T> {
  const { stdout } = await execFileAsync(
    '/usr/bin/python3',
    [
      path.join(nativeDirectory(), 'desktop.py'),
      operation,
      ...(argument === undefined ? [] : Array.isArray(argument) ? argument : [argument])
    ],
    {
      timeout: operation === 'paste' ? 120_000 : 10_000,
      maxBuffer: 24 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${path.join(nativeDirectory(), 'bin')}:${process.env['PATH'] ?? ''}`
      }
    }
  )
  return JSON.parse(stdout) as T
}

/** Install the GNOME bridge only after capture was enabled by the user. */
export async function prepareLinuxCapture(): Promise<void> {
  if (!isWaylandSession() || !/gnome|ubuntu/i.test(process.env['XDG_CURRENT_DESKTOP'] ?? '')) return
  const target = path.join(
    process.env['XDG_DATA_HOME'] || path.join(os.homedir(), '.local/share'),
    'gnome-shell/extensions',
    EXTENSION
  )
  const source = path.join(nativeDirectory(), EXTENSION)
  const extension = await fs.readFile(path.join(source, 'extension.js'), 'utf8')
  const metadata = await fs.readFile(path.join(source, 'metadata.json'), 'utf8')
  let current = ''
  let currentMetadata = ''
  try {
    current = await fs.readFile(path.join(target, 'extension.js'), 'utf8')
    currentMetadata = await fs.readFile(path.join(target, 'metadata.json'), 'utf8')
  } catch {
    /* first setup */
  }
  if (current !== extension || currentMetadata !== metadata) {
    await fs.mkdir(target, { recursive: true })
    await fs.copyFile(path.join(source, 'metadata.json'), path.join(target, 'metadata.json'))
    await fs.writeFile(path.join(target, 'extension.js'), extension)
  }
  try {
    await execFileAsync('gnome-extensions', ['enable', EXTENSION], { timeout: 5000 })
  } catch {
    throw new Error(
      'Enable Off Grid AI Capture in GNOME Extensions. If it is not listed, sign out of Linux and sign in once, then enable capture again.'
    )
  }
}

export async function readFocusedWindow(): Promise<FocusedWindow | undefined> {
  if (!isWaylandSession()) {
    // The get-windows addon runs in this process: a fault in it must not end every launch.
    const { nativeSteps } = await import('./native-step-guard')
    return nativeSteps().run(
      'active-window',
      async () => {
        const { activeWindow } = await import('get-windows')
        return activeWindow({ screenRecordingPermission: false, accessibilityPermission: false })
      },
      () => undefined
    )
  }
  try {
    return (await desktopCall<FocusedWindow | null>('focus')) ?? undefined
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    // GNOME keeps an extension it stopped (state ERROR or OUT OF DATE) stopped until the next
    // sign-in; restarting this app cannot wake it, so say the step that does.
    if (await helperStoppedByGnome())
      throw new Error(
        'GNOME stopped the Off Grid AI Capture helper. Sign out of Linux and back in once, and capture starts again.'
      )
    throw new Error(
      'The Linux desktop could not provide the active window. Enable the Off Grid AI Capture desktop helper. ' +
        detail
    )
  }
}

/** The open windows on macOS and Windows, each with its app. On Linux the accessibility helper reads them, one window at a
 *  time: this package lists none when a single window does not say which process it is. macOS gives titles only
 *  with screen recording allowed, and is never asked for it here. */
export async function readOpenWindows(
  screenRecordingAllowed = true
): Promise<{ title: string; app: string; processId: number }[]> {
  const { nativeSteps } = await import('./native-step-guard')
  try {
    return await nativeSteps().run(
      'active-window',
      async () => {
        const { openWindows } = await import('get-windows')
        const windows = await openWindows({
          screenRecordingPermission: screenRecordingAllowed,
          accessibilityPermission: false
        })
        return windows.map(({ title, owner }) => ({
          title,
          app: owner.name,
          processId: owner.processId
        }))
      },
      () => []
    )
  } catch {
    return []
  }
}

/** Whether GNOME holds the capture helper in a stopped state that only a new sign-in clears. */
async function helperStoppedByGnome(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('gnome-extensions', ['info', EXTENSION], {
      timeout: 5000,
      // The State label is translated; the parser reads the English one.
      env: { ...process.env, LC_ALL: 'C' }
    })
    return /^\s*State:\s*(ERROR|OUT OF DATE)\s*$/im.test(stdout)
  } catch {
    return false
  }
}

export async function captureWaylandWindow(id: number): Promise<Buffer | null> {
  const captured = await desktopCall<{ png: string } | null>('capture', String(id))
  return captured?.png ? Buffer.from(captured.png, 'base64') : null
}

export async function activateWaylandWindow(token: string): Promise<boolean> {
  return desktopCall<boolean>('activate', token)
}

export async function pasteDesktopWindow(token: string, autoSend: boolean): Promise<boolean> {
  return desktopCall<boolean>('paste', [token, String(autoSend)])
}
