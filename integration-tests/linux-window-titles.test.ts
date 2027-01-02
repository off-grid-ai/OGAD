import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

// The system's accessibility library and xprop are synthetic. The shipped helper runs as a real process.
// Without its message bus the real library ends the process, so the stand-in does too.
it.runIf(process.platform !== 'win32')(
  'lists every X11 window when one says little and the accessibility bus is off',
  async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'window-titles-'))
    try {
      mkdirSync(path.join(folder, 'gi'))
      writeFileSync(path.join(folder, 'gi/__init__.py'), 'def require_version(*_): pass\n')
      writeFileSync(
        path.join(folder, 'gi/repository.py'),
        'import os\nclass Atspi:\n    @staticmethod\n    def get_desktop(_): os.abort()\nclass Gio: pass\n'
      )
      const xprop = path.join(folder, 'xprop')
      writeFileSync(
        xprop,
        `#!/bin/sh
case "$*" in
  *_NET_CLIENT_LIST_STACKING*) echo '_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x1, 0x2, 0x3';;
  *0x1*) printf '%s\\n' '_NET_WM_NAME = "Notes \\"draft\\" — Café"' 'WM_NAME = "Notes"';;
  *0x2*) printf '%s\\n' '_NET_WM_NAME:  not found.' 'WM_NAME:  not found.';;
  *0x3*) printf '%s\\n' '_NET_WM_NAME:  not found.' 'WM_NAME = "Paint order"';;
esac
`
      )
      chmodSync(xprop, 0o755)
      const { stdout } = await promisify(execFile)(
        'python3',
        [path.resolve('resources/linux-desktop/accessibility.py'), 'windows'],
        {
          timeout: 15_000,
          env: {
            ...process.env,
            PATH: `${folder}:${process.env.PATH}`,
            PYTHONPATH: folder,
            PYTHONDONTWRITEBYTECODE: '1',
            PYTHONIOENCODING: 'utf-8',
            DISPLAY: ':0',
            XDG_SESSION_TYPE: 'x11'
          }
        }
      )
      expect(JSON.parse(stdout)).toEqual(['Notes "draft" — Café', 'Paint order'])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  },
  20_000
)

it.runIf(process.platform !== 'win32')(
  'names the app of an open window, and none for a title nobody has',
  async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'window-app-'))
    try {
      mkdirSync(path.join(folder, 'gi'))
      writeFileSync(path.join(folder, 'gi/__init__.py'), 'def require_version(*_): pass\n')
      writeFileSync(
        path.join(folder, 'gi/repository.py'),
        `from types import SimpleNamespace as Box
class Node:
    def __init__(self, name, *kids): self.name, self.kids = name, kids
    def get_name(self): return self.name
    def get_child_count(self): return len(self.kids)
    def get_child_at_index(self, index): return self.kids[index]
    def get_state_set(self): return Box(contains=lambda _: True)
    def get_component_iface(self):
        return Box(get_extents=lambda _: Box(x=0, y=0, width=300, height=200))
class Atspi:
    StateType = Box(SHOWING=1, ACTIVE=2)
    CoordType = Box(SCREEN=0)
    @staticmethod
    def get_desktop(_):
        return Node('desktop', Node('Painter', Node('Palette'), Node('Paint order')), Node('Notes', Node('Inbox')))
class Gio: pass
`
      )
      const appOf = async (title: string): Promise<unknown> =>
        JSON.parse(
          (
            await promisify(execFile)(
              'python3',
              [path.resolve('resources/linux-desktop/accessibility.py'), 'window-app', title],
              {
                timeout: 15_000,
                env: { ...process.env, PYTHONPATH: folder, PYTHONDONTWRITEBYTECODE: '1' }
              }
            )
          ).stdout
        )
      expect(await appOf('Paint order')).toBe('Painter')
      expect(await appOf('Inbox')).toBe('Notes')
      expect(await appOf('Holiday plans')).toBeNull()
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  },
  20_000
)
