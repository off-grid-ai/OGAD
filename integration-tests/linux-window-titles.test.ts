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
