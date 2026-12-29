/**
 * A database file that will not open (a wrong key after the OS keychain changed, or a file left broken
 * by a crash when the disk filled up) must never crash the app. The file and its key are moved aside,
 * whole, into a dated folder beside them; the app starts on a fresh database; and the user is told
 * plainly, with a way to put the old data back. Nothing is ever deleted here.
 */
import fs from 'fs'
import path from 'path'

/** The files that together make one database: the file, its write-ahead log, and its key. */
const PARTS = ['', '-wal', '-shm']
const KEY_FILE = '.dbkey'
const RECORD = 'recovery.json'

export type DatabaseRecovery = {
  /** The folder holding the database that would not open. */
  folder: string
  /** SQLite's own words for why it would not open. */
  reason: string
  at: string
}

/** The database's key exists but the OS keychain can't decrypt it yet. The data is fine; wait. */
export class DatabaseLockedError extends Error {
  constructor(cause: unknown) {
    super("The saved data's key can't be unlocked yet", { cause })
    this.name = 'DatabaseLockedError'
  }
}

/** True for the errors that mean the file itself can't be read: not a database, or malformed. */
export function isUnreadableDatabase(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  if (code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT') return true
  return (
    typeof message === 'string' &&
    /file is not a database|database disk image is malformed/i.test(message)
  )
}

function setAsideRoot(dbPath: string): string {
  return path.join(path.dirname(dbPath), 'set-aside')
}

function moveParts(dbPath: string, into: string): void {
  fs.mkdirSync(into, { recursive: true })
  const name = path.basename(dbPath)
  for (const part of PARTS) {
    const from = `${dbPath}${part}`
    if (fs.existsSync(from)) fs.renameSync(from, path.join(into, `${name}${part}`))
  }
  const key = path.join(path.dirname(dbPath), KEY_FILE)
  if (fs.existsSync(key)) fs.renameSync(key, path.join(into, KEY_FILE))
}

function freshFolder(dbPath: string, label: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let folder = path.join(setAsideRoot(dbPath), `${label}-${stamp}`)
  for (let n = 2; fs.existsSync(folder); n += 1)
    folder = path.join(setAsideRoot(dbPath), `${label}-${stamp}-${n}`)
  return folder
}

function setAside(dbPath: string, label: string, reason: string): DatabaseRecovery {
  const folder = freshFolder(dbPath, label)
  moveParts(dbPath, folder)
  const recovery: DatabaseRecovery = { folder, reason, at: new Date().toISOString() }
  fs.writeFileSync(path.join(setAsideRoot(dbPath), RECORD), JSON.stringify(recovery, null, 2))
  return recovery
}

/** Move the unreadable database and its key aside, and remember it so the user is told once. */
export function setAsideUnreadable(dbPath: string, error: unknown): DatabaseRecovery {
  return setAside(dbPath, 'unreadable', error instanceof Error ? error.message : String(error))
}

/**
 * The person confirmed they want to start fresh while the keychain can't unlock the key. The database
 * and its key move aside whole, exactly as they are, and are remembered so they can be put back.
 */
export function setAsideLocked(dbPath: string): DatabaseRecovery {
  return setAside(dbPath, 'locked', "The system keychain couldn't unlock the key, so you chose to start fresh.")
}

/** The set-aside database the user has not been told about yet, if any. */
export function pendingRecovery(dbPath: string): DatabaseRecovery | null {
  try {
    const recovery = JSON.parse(
      fs.readFileSync(path.join(setAsideRoot(dbPath), RECORD), 'utf8')
    ) as DatabaseRecovery
    return fs.existsSync(recovery.folder) ? recovery : null
  } catch {
    return null
  }
}

/**
 * Every fresh start a Restore moved aside (set-aside/fresh-start-*), newest first. Each holds what
 * was written while the old data was away; none is ever deleted, so the person is shown them all.
 */
export function freshStartFolders(dbPath: string): string[] {
  const root = setAsideRoot(dbPath)
  try {
    return fs
      .readdirSync(root)
      .filter((name) => name.startsWith('fresh-start-'))
      .filter((name) => fs.statSync(path.join(root, name)).isDirectory())
      .sort()
      .reverse()
      .map((name) => path.join(root, name))
  } catch {
    return []
  }
}

/** The user has seen it; the old data stays where it is. */
export function acknowledgeRecovery(dbPath: string): void {
  fs.rmSync(path.join(setAsideRoot(dbPath), RECORD), { force: true })
}

/**
 * Put the old database back. The fresh one (and anything written to it since) is moved aside in its
 * own folder, so this deletes nothing either. The caller must have closed the database first.
 */
export function restoreSetAside(dbPath: string, recovery: DatabaseRecovery): string {
  const fresh = freshFolder(dbPath, 'fresh-start')
  moveParts(dbPath, fresh)
  const name = path.basename(dbPath)
  for (const part of PARTS) {
    const from = path.join(recovery.folder, `${name}${part}`)
    if (fs.existsSync(from)) fs.renameSync(from, `${dbPath}${part}`)
  }
  const key = path.join(recovery.folder, KEY_FILE)
  if (fs.existsSync(key)) fs.renameSync(key, path.join(path.dirname(dbPath), KEY_FILE))
  try {
    fs.rmdirSync(recovery.folder) // empty by now; anything else in it stays
  } catch {
    /* left as it is */
  }
  acknowledgeRecovery(dbPath)
  return fresh
}
