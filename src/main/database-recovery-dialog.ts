/**
 * Tells the user, once the window is up, that their saved data would not open and was kept aside,
 * and lets them put it back. See database-recovery.ts for what is moved where.
 */
import { app, dialog, shell, type BrowserWindow } from 'electron'
import { closeDB, databasePath } from './database'
import { acknowledgeRecovery, pendingRecovery, restoreSetAside } from './database-recovery'

const CONTINUE = 0
const SHOW = 1
const RESTORE = 2

export async function showDatabaseRecovery(win: BrowserWindow): Promise<void> {
  const dbPath = databasePath()
  const recovery = pendingRecovery(dbPath)
  if (!recovery) return
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Your saved data is safe',
    message: "Off Grid AI couldn't open your saved data, so it started fresh.",
    detail:
      `Nothing was deleted. Your old chats, notes and settings are kept in:\n${recovery.folder}\n\n` +
      'This can happen if your disk filled up while the app was running, or if your system keychain ' +
      'changed. Restore puts the old data back and restarts the app. If it still won’t open, you’ll see ' +
      'this message again and nothing is lost.',
    buttons: ['Continue with a fresh start', 'Show the old data', 'Restore and restart'],
    defaultId: CONTINUE,
    cancelId: CONTINUE
  })
  if (response === SHOW) {
    shell.showItemInFolder(recovery.folder)
    return // still pending, so it's offered again next launch
  }
  if (response === RESTORE) {
    closeDB()
    restoreSetAside(dbPath, recovery)
    app.relaunch()
    app.exit(0)
    return
  }
  acknowledgeRecovery(dbPath)
}
