import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { repairAppImageLaunchers } from '../linux-launcher-repair'

let home: string
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'oga-launchers-'))
  mkdirSync(path.join(home, '.local/share/applications'), { recursive: true })
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const entry = (exec: string): string =>
  `[Desktop Entry]\nName=Off Grid AI\nExec="${exec}" --no-sandbox %U\nTryExec=${exec}\nType=Application\n`

it('points a menu entry whose AppImage an update removed at the one that is running', async () => {
  const file = path.join(home, '.local/share/applications/off-grid-ai.desktop')
  const running = path.join(home, 'Apps/off-grid-ai.AppImage')
  writeFileSync(file, entry(path.join(home, 'Apps/off-grid-ai-0.0.62.AppImage')))

  expect(await repairAppImageLaunchers({ APPIMAGE: running }, home)).toEqual([file])
  expect(readFileSync(file, 'utf8')).toBe(entry(running))
})

it('leaves an entry that still works, and other apps, alone', async () => {
  const folder = path.join(home, '.local/share/applications')
  const kept = path.join(home, 'off-grid-ai-0.0.62.AppImage')
  writeFileSync(kept, '')
  writeFileSync(path.join(folder, 'old-copy.desktop'), entry(kept))
  writeFileSync(path.join(folder, 'other.desktop'), entry('/gone/Other-1.0.0.AppImage'))

  expect(await repairAppImageLaunchers({ APPIMAGE: '/opt/off-grid-ai.AppImage' }, home)).toEqual([])
  expect(await repairAppImageLaunchers({}, home)).toEqual([])
})
