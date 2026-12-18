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

it('leaves an entry whose path has a space alone, and writes the running path as it is', async () => {
  const folder = path.join(home, '.local/share/applications')
  const spaced = entry(path.join(home, 'Alice Smith/Apps/off-grid-ai-0.0.62.AppImage'))
  writeFileSync(path.join(folder, 'spaced.desktop'), spaced)
  const odd = path.join(folder, 'odd.desktop')
  writeFileSync(odd, entry('/gone/off-grid-ai-0.0.61.AppImage'))

  const running = '/opt/$&off-grid-ai.AppImage'
  expect(await repairAppImageLaunchers({ APPIMAGE: running }, home)).toEqual([odd])
  expect(readFileSync(path.join(folder, 'spaced.desktop'), 'utf8')).toBe(spaced)
  expect(readFileSync(odd, 'utf8')).toBe(entry(running))
})

it('leaves a quoted path with a space just before a slash alone', async () => {
  const folder = path.join(home, '.local/share/applications')
  const spaced = `[Desktop Entry]\nName=Off Grid AI\nExec="${path.join(home, 'Alice ')}/Apps/off-grid-ai-0.0.62.AppImage" %U\nType=Application\n`
  writeFileSync(path.join(folder, 'spaced.desktop'), spaced)

  expect(
    await repairAppImageLaunchers({ APPIMAGE: path.join(home, 'off-grid-ai.AppImage') }, home)
  ).toEqual([])
  expect(readFileSync(path.join(folder, 'spaced.desktop'), 'utf8')).toBe(spaced)
})

it('repairs an entry written with spaces around the equals sign', async () => {
  const file = path.join(home, '.local/share/applications/spaced-equals.desktop')
  const running = path.join(home, 'Apps/off-grid-ai.AppImage')
  const gone = path.join(home, 'Apps/off-grid-ai-0.0.62.AppImage')
  const spacedEntry = (exec: string): string =>
    `[Desktop Entry]\nName=Off Grid AI\nExec = ${exec} %U\nTryExec = ${exec}\nType=Application\n`
  writeFileSync(file, spacedEntry(gone))

  expect(await repairAppImageLaunchers({ APPIMAGE: running }, home)).toEqual([file])
  expect(readFileSync(file, 'utf8')).toBe(spacedEntry(running))
})
