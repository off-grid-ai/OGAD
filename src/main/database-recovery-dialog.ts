/**
 * Tells the user, once the window is up, that their saved data would not open and was kept aside,
 * and lets them put it back. See database-recovery.ts for what is moved where.
 */
import { app, dialog, shell, type BrowserWindow } from 'electron'
import { canUnlockDatabase, closeDB, databasePath } from './database'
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

const TRY_AGAIN = 0

/**
 * Before anything opens the database: while its key exists but the keychain can't decrypt it, ask the
 * user to unlock it and try again. The database is never touched in the meantime.
 */
export async function waitForDatabaseUnlock(): Promise<void> {
  while (!canUnlockDatabase()) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: "Can't unlock your data yet",
      message: "Off Grid AI can't unlock your saved data yet.",
      detail:
        'Your chats, notes and settings are safe and untouched. Your system keychain did not hand over ' +
        'the key. Unlock your keychain or sign in again, then choose Try again.',
      buttons: ['Try again', 'Quit'],
      defaultId: TRY_AGAIN,
      cancelId: 1
    })
    if (response !== TRY_AGAIN) {
      app.exit(0)
      return new Promise(() => {})
    }
  }
}
