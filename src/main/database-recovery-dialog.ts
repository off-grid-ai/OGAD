/**
 * Tells the user, once the window is up, that their saved data would not open and was kept aside,
 * and lets them put it back. See database-recovery.ts for what is moved where.
 */
import { app, dialog, shell, type BrowserWindow } from 'electron'
import {
  canUnlockDatabase,
  closeDB,
  databasePath,
  setAsideOpens,
  startFreshKeepingLocked
} from './database'
import {
  acknowledgeRecovery,
  freshStartFolders,
  pendingRecovery,
  restoreSetAside
} from './database-recovery'

const CONTINUE = 0

/** The fresh starts earlier Restores kept aside, named so none is forgotten. */
function earlierFreshStarts(dbPath: string): string {
  const folders = freshStartFolders(dbPath)
  if (!folders.length) return ''
  return `What you wrote during earlier fresh starts is kept too, in:\n${folders.join('\n')}\n\n`
}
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
      earlierFreshStarts(dbPath) +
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
    if (!setAsideOpens(recovery.folder)) {
      // Putting back a key the keychain can't unlock (or one that doesn't fit) would only lock the app
      // again, so the old data stays where it is and the person is told what to do.
      await dialog.showMessageBox(win, {
        type: 'info',
        title: "Your old data can't be opened yet",
        message: "Off Grid AI can't open your old data yet, so it hasn't been put back.",
        detail:
          `It is safe and untouched in:\n${recovery.folder}\n\n` +
          'Your system keychain still can’t unlock its key. Unlock your keychain or sign in again, then ' +
          'restart Off Grid AI and choose Restore.',
        buttons: ['OK']
      })
      return // still pending, so it's offered again next launch
    }
    closeDB()
    restoreSetAside(dbPath, recovery)
    app.relaunch()
    app.exit(0)
    return
  }
  acknowledgeRecovery(dbPath)
}

const TRY_AGAIN = 0
const START_FRESH = 1
const CONFIRM_FRESH = 0

/**
 * Before anything opens the database: while its key exists but the keychain can't decrypt it, ask the
 * user to unlock it and try again. The database is never touched in the meantime. If the key never
 * comes back, the person can start fresh: after they confirm, the locked data moves aside whole (never
 * deleted or overwritten) and the recovery notice tells them where it is and offers to put it back.
 */
let unlockWaitDone = false

/**
 * False while startup is still waiting for the database's key. Until then nothing may open a window
 * (a window opens the database); startup opens the window itself once the wait ends.
 */
export function databaseUnlockWaitDone(): boolean {
  return unlockWaitDone
}

/** Exit code for a server-only run that can't unlock its data: EX_CONFIG (78), so a supervisor can tell. */
export const LOCKED_HEADLESS_EXIT = 78

export async function waitForDatabaseUnlock(options: { headless?: boolean } = {}): Promise<void> {
  // A server-only run has no one to answer a dialog: it says why and exits, the data untouched.
  if (options.headless && !canUnlockDatabase()) {
    console.error(
      "[db] the saved data's key can't be unlocked (the system keychain did not hand it over); " +
        'the server is not starting. Unlock the keychain or sign in, then start it again. Nothing was changed.'
    )
    app.exit(LOCKED_HEADLESS_EXIT)
    return new Promise(() => {})
  }
  while (!canUnlockDatabase()) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: "Can't unlock your data yet",
      message: "Off Grid AI can't unlock your saved data yet.",
      detail:
        'Your chats, notes and settings are safe and untouched. Your system keychain did not hand over ' +
        'the key. Unlock your keychain or sign in again, then choose Try again.\n\n' +
        'If the key won’t come back, Start fresh keeps your locked data aside, whole, and opens an empty app.',
      buttons: ['Try again', 'Start fresh…', 'Quit'],
      defaultId: TRY_AGAIN,
      cancelId: 2
    })
    if (response === TRY_AGAIN) continue
    if (response === START_FRESH) {
      const confirm = await dialog.showMessageBox({
        type: 'question',
        title: 'Start fresh?',
        message: 'Start fresh and keep your locked data aside?',
        detail:
          'Nothing is deleted. Your chats, notes and settings move, with their key and exactly as they are, ' +
          'to a folder beside the app’s data, and Off Grid AI opens empty. The app shows you where they ' +
          'are, and once your keychain unlocks you can choose Restore to put them back.',
        buttons: ['Start fresh', 'Go back'],
        defaultId: 1,
        cancelId: 1
      })
      if (confirm.response === CONFIRM_FRESH) startFreshKeepingLocked()
      continue
    }
    app.exit(0)
    return new Promise(() => {})
  }
  unlockWaitDone = true
}
