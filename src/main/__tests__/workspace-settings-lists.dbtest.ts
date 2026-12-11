/**
 * Files and terminal settings saved from two windows at once, through the real settings module and
 * encrypted SQLite. Only Electron (a process boundary) is faked.
 *
 * Each window edits from the settings it last saw. List edits and patches are merged in main
 * against what is saved, so neither window's change is lost.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-workspace-lists-'))

vi.mock('electron', () => ({
  app: {
    getPath: () => TMP_DIR,
    getVersion: () => '0.0.0-test',
    isPackaged: false,
    getAppPath: () => process.cwd()
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
    decryptString: (value: Buffer) => value.toString().replace(/^encrypted:/, '')
  }
}))

afterAll(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true })
})

describe('files and terminal settings from two windows', () => {
  it('keeps both windows’ list edits and their other changes', async () => {
    const settings = await import('../workspace/settings')
    const database = await import('../database')
    const taxes = path.join(TMP_DIR, 'Taxes')
    const health = path.join(TMP_DIR, 'Health')

    // Both windows opened Settings on the same saved state.
    const seen = settings.getWorkspaceSettings()

    // Window A adds one folder to never look in; window B, not yet told, adds another.
    settings.editWorkspaceList('blocked', 'add', taxes)
    settings.editWorkspaceList('blocked', 'add', health)
    // A removes a command rule while B adds one; B also changes the mode it saw.
    const firstRule = seen.commandRules[0]
    if (firstRule) settings.editWorkspaceList('commandRules', 'remove', firstRule)
    settings.editWorkspaceList('commandRules', 'add', 'npm test')
    settings.patchWorkspaceSettings({ networkForCommands: true })

    const saved = settings.getWorkspaceSettings()
    expect(saved.blocked).toEqual(expect.arrayContaining([taxes, health]))
    expect(saved.commandRules).toContain('npm test')
    if (firstRule) expect(saved.commandRules).not.toContain(firstRule)
    expect(saved.networkForCommands).toBe(true)

    // Adding what is already there changes nothing.
    settings.editWorkspaceList('blocked', 'add', taxes)
    expect(settings.getWorkspaceSettings().blocked.filter((f) => f === taxes)).toHaveLength(1)

    database.getDB().close()
  })
})
