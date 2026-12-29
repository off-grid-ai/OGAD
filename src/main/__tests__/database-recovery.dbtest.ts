/**
 * A database that will not open never crashes the app: a broken file or a wrong key is moved aside
 * whole (with its key), the app opens a fresh database, and restoring puts the old data back without
 * deleting the fresh one. Real SQLCipher files on disk.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-db-recovery-'))

// The OS keychain: a key is stored as its own bytes, so a test can write a wrong one, or lock it.
const keychain = vi.hoisted(() => ({ locked: false }))
// What the app asked Electron to do: exit codes, and the dialogs it showed (none answered here).
const shown = vi.hoisted(() => ({ exits: [] as number[], dialogs: [] as string[] }))
vi.mock('electron', () => ({
  app: {
    getPath: () => TMP_DIR,
    isPackaged: false,
    getAppPath: () => process.cwd(),
    exit: (code: number) => shown.exits.push(code)
  },
  dialog: {
    showMessageBox: (...args: unknown[]) => {
      const options = args[args.length - 1] as { title?: string }
      shown.dialogs.push(options.title ?? '')
      return new Promise(() => {})
    }
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => {
      if (keychain.locked) throw new Error('Decryption is not available.')
      return b.toString()
    }
  }
}))

import {
  canUnlockDatabase,
  closeDB,
  databasePath,
  getDB,
  getSetting,
  setAsideOpens,
  startFreshKeepingLocked
} from '../database'
import { freshStartFolders, pendingRecovery, restoreSetAside } from '../database-recovery'
import {
  LOCKED_HEADLESS_EXIT,
  databaseUnlockWaitDone,
  waitForDatabaseUnlock
} from '../database-recovery-dialog'
import { configureRuntime } from '../runtime-env'

configureRuntime({ dataDir: TMP_DIR })
const DB_PATH = databasePath()
const KEY_PATH = path.join(TMP_DIR, '.dbkey')
const RIGHT_KEY = 'a'.repeat(64)

function encryptedDb(key: string): void {
  const db = new Database(DB_PATH)
  db.pragma(`key = '${key}'`)
  db.exec("CREATE TABLE test_kept (note TEXT); INSERT INTO test_kept VALUES ('my old note')")
  db.close()
  fs.writeFileSync(KEY_PATH, key)
}

function setAsideFolders(): string[] {
  const root = path.join(TMP_DIR, 'set-aside')
  return fs.existsSync(root)
    ? fs.readdirSync(root).filter((name) => fs.statSync(path.join(root, name)).isDirectory())
    : []
}

beforeEach(() => {
  keychain.locked = false
  shown.exits.length = 0
  shown.dialogs.length = 0
  closeDB()
  for (const name of fs.readdirSync(TMP_DIR))
    fs.rmSync(path.join(TMP_DIR, name), { recursive: true, force: true })
})

describe('a database that will not open', () => {
  it('opens fresh when the file is not a database, and keeps the broken file byte for byte', () => {
    const junk = Buffer.from('this was half-written when the disk filled up '.repeat(200))
    fs.writeFileSync(DB_PATH, junk)

    expect(() => getDB()).not.toThrow()
    expect(getSetting('ui.zoom', 0)).toBe(0)

    const recovery = pendingRecovery(DB_PATH)
    expect(recovery?.reason).toMatch(/not a database/i)
    expect(fs.readFileSync(path.join(recovery!.folder, 'memories.db'))).toEqual(junk)
  })

  it('opens fresh on a wrong key, keeps the file with its key, and restores it once the key is right', () => {
    encryptedDb(RIGHT_KEY)
    fs.writeFileSync(KEY_PATH, 'b'.repeat(64)) // the keychain now hands back a different key

    expect(() => getDB()).not.toThrow()
    getDB().exec(
      "CREATE TABLE IF NOT EXISTS test_since (x TEXT); INSERT INTO test_since VALUES ('fresh')"
    )
    const recovery = pendingRecovery(DB_PATH)!
    expect(fs.readdirSync(recovery.folder).sort()).toEqual(['.dbkey', 'memories.db'])

    // The keychain is back to the right key: restoring brings the old data back.
    fs.writeFileSync(path.join(recovery.folder, '.dbkey'), RIGHT_KEY)
    closeDB()
    const fresh = restoreSetAside(DB_PATH, recovery)

    expect(getDB().prepare('SELECT note FROM test_kept').get()).toEqual({ note: 'my old note' })
    expect(pendingRecovery(DB_PATH)).toBeNull()
    expect(fs.existsSync(recovery.folder)).toBe(false)
    // The fresh start is kept too, with what was written to it.
    closeDB()
    const kept = new Database(path.join(fresh, 'memories.db'))
    kept.pragma(`key = '${fs.readFileSync(path.join(fresh, '.dbkey'), 'utf8')}'`)
    expect(kept.prepare('SELECT x FROM test_since').get()).toEqual({ x: 'fresh' })
    kept.close()
  })

  it('leaves the database untouched while the keychain is locked, and opens it once unlocked', () => {
    encryptedDb(RIGHT_KEY)
    const before = fs.readdirSync(TMP_DIR).sort()
    const bytes = fs.readFileSync(DB_PATH)
    keychain.locked = true

    expect(canUnlockDatabase()).toBe(false)
    expect(() => getDB()).toThrow(/can't be unlocked yet/)
    expect(fs.readdirSync(TMP_DIR).sort()).toEqual(before)
    expect(fs.readFileSync(DB_PATH)).toEqual(bytes)
    expect(fs.readFileSync(KEY_PATH, 'utf8')).toBe(RIGHT_KEY)
    expect(setAsideFolders()).toEqual([])
    expect(pendingRecovery(DB_PATH)).toBeNull()

    keychain.locked = false
    expect(canUnlockDatabase()).toBe(true)
    expect(getDB().prepare('SELECT note FROM test_kept').get()).toEqual({ note: 'my old note' })
  })

  it('leaves a healthy encrypted database where it is', () => {
    encryptedDb(RIGHT_KEY)

    expect(getDB().prepare('SELECT note FROM test_kept').get()).toEqual({ note: 'my old note' })
    expect(pendingRecovery(DB_PATH)).toBeNull()
    expect(setAsideFolders()).toEqual([])
  })
})

describe('starting fresh while the key is locked', () => {
  it('moves the locked data aside whole, only when asked, and opens an empty app', () => {
    encryptedDb(RIGHT_KEY)
    const bytes = fs.readFileSync(DB_PATH)
    keychain.locked = true

    const recovery = startFreshKeepingLocked()

    expect(canUnlockDatabase()).toBe(true)
    expect(getDB().prepare("SELECT name FROM sqlite_master WHERE name = 'test_kept'").get()).toBeUndefined()
    expect(fs.readdirSync(recovery.folder).sort()).toEqual(['.dbkey', 'memories.db'])
    expect(fs.readFileSync(path.join(recovery.folder, 'memories.db'))).toEqual(bytes)
    expect(fs.readFileSync(path.join(recovery.folder, '.dbkey'), 'utf8')).toBe(RIGHT_KEY)
    expect(pendingRecovery(DB_PATH)?.folder).toBe(recovery.folder)
    expect(path.basename(recovery.folder)).toMatch(/^locked-/)
  })

  it('offers Restore only once the kept key unlocks and opens the data', () => {
    encryptedDb(RIGHT_KEY)
    keychain.locked = true
    const recovery = startFreshKeepingLocked()

    // Still locked: putting this key back would only lock the app again.
    expect(setAsideOpens(recovery.folder)).toBe(false)

    // Unlocked, but the keychain hands back a key that doesn't fit the file.
    keychain.locked = false
    fs.writeFileSync(path.join(recovery.folder, '.dbkey'), 'b'.repeat(64))
    expect(setAsideOpens(recovery.folder)).toBe(false)

    // The right key, unlocked: Restore brings the old data back.
    fs.writeFileSync(path.join(recovery.folder, '.dbkey'), RIGHT_KEY)
    expect(setAsideOpens(recovery.folder)).toBe(true)
    closeDB()
    restoreSetAside(DB_PATH, recovery)
    expect(getDB().prepare('SELECT note FROM test_kept').get()).toEqual({ note: 'my old note' })
  })
})

describe('waiting for the key at startup', () => {
  it('a server-only run with a locked key exits with a log, shows no dialog, and changes nothing', async () => {
    encryptedDb(RIGHT_KEY)
    const bytes = fs.readFileSync(DB_PATH)
    keychain.locked = true

    void waitForDatabaseUnlock({ headless: true })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(shown.exits).toEqual([LOCKED_HEADLESS_EXIT])
    expect(shown.dialogs).toEqual([])
    expect(fs.readFileSync(DB_PATH)).toEqual(bytes)
    expect(databaseUnlockWaitDone()).toBe(false)
  })

  it('a window may open only once the wait has ended', async () => {
    encryptedDb(RIGHT_KEY)
    keychain.locked = true
    void waitForDatabaseUnlock()
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The unlock dialog is up: a second launch now must not open a window (it would open the database).
    expect(shown.dialogs).toEqual(["Can't unlock your data yet"])
    expect(databaseUnlockWaitDone()).toBe(false)

    keychain.locked = false
    await waitForDatabaseUnlock()
    expect(databaseUnlockWaitDone()).toBe(true)
  })
})

describe('every fresh start is kept and named', () => {
  it('lists each fresh start a Restore moved aside, newest first', () => {
    encryptedDb(RIGHT_KEY)
    fs.writeFileSync(KEY_PATH, 'b'.repeat(64))
    getDB() // sets the database aside
    let recovery = pendingRecovery(DB_PATH)!
    fs.writeFileSync(path.join(recovery.folder, '.dbkey'), RIGHT_KEY)
    closeDB()
    const first = restoreSetAside(DB_PATH, recovery)

    fs.writeFileSync(KEY_PATH, 'c'.repeat(64))
    getDB()
    recovery = pendingRecovery(DB_PATH)!
    fs.writeFileSync(path.join(recovery.folder, '.dbkey'), RIGHT_KEY)
    closeDB()
    const second = restoreSetAside(DB_PATH, recovery)

    expect(first).not.toBe(second)
    expect(freshStartFolders(DB_PATH)).toEqual([second, first].sort().reverse())
  })
})
