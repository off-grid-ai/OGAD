// Secure secret storage — OAuth tokens, connector credentials, API keys. Backed
// by Electron safeStorage (macOS Keychain under the hood), so secrets are
// encrypted at rest with an OS-held key, NEVER plaintext in SQLite. This is a
// hard prerequisite for the "act" pillar: an integration that leaks tokens
// violates the off-grid promise.

import { safeStorage } from 'electron'
import { getDB } from './database'

let ready = false
let unavailableWarningLogged = false
// Keys whose stored value the OS key does not open right now: a locked keychain, or a Keychain item
// replaced since the value was written. Each read still tries (a keychain that unlocks reads again),
// but the failure is logged once per key, not on every read: Sync polls its pairing secrets every
// second, and a stack trace each time rotated the log away.
const unreadable = new Set<string>()

function reportUnavailable(): void {
  if (unavailableWarningLogged) return
  unavailableWarningLogged = true
  console.error('[secrets] OS encryption unavailable - protected secrets cannot be read or written')
}

function ensure(): void {
  if (ready) return
  getDB().exec(
    `CREATE TABLE IF NOT EXISTS secrets (
       key TEXT PRIMARY KEY,
       blob BLOB NOT NULL,            -- safeStorage-encrypted bytes
       updated_at INTEGER NOT NULL DEFAULT 0
     )`
  )
  ready = true
}

/** True if the OS provides real encryption (Keychain available). */
export function secretsAvailable(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

export function setSecret(key: string, value: string): boolean {
  ensure()
  if (!secretsAvailable()) {
    reportUnavailable()
    return false
  }
  const enc = safeStorage.encryptString(value)
  getDB()
    .prepare(
      `INSERT INTO secrets (key, blob, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at`
    )
    .run(key, enc, Date.now())
  unreadable.delete(key)
  return true
}

export function getSecret(key: string): string | null {
  ensure()
  const row = getDB().prepare('SELECT blob FROM secrets WHERE key = ?').get(key) as
    { blob: Buffer } | undefined
  if (!row) return null
  if (!secretsAvailable()) {
    reportUnavailable()
    return null
  }
  try {
    const value = safeStorage.decryptString(row.blob)
    unreadable.delete(key)
    return value
  } catch (e) {
    if (!unreadable.has(key)) console.error('[secrets] decrypt failed for', key, e)
    unreadable.add(key)
    return null
  }
}

/** True when the stored value for this key was last read and the OS key could not open it. */
export function isSecretUnreadable(key: string): boolean {
  return unreadable.has(key)
}

export function deleteSecret(key: string): void {
  ensure()
  getDB().prepare('DELETE FROM secrets WHERE key = ?').run(key)
  unreadable.delete(key)
}

/** Delete every secret owned by one namespace without exposing or decrypting values. */
export function deleteSecretsByPrefix(prefix: string): void {
  ensure()
  getDB().prepare('DELETE FROM secrets WHERE substr(key, 1, ?) = ?').run(prefix.length, prefix)
  for (const key of unreadable.keys()) if (key.startsWith(prefix)) unreadable.delete(key)
}

/** Key names only (never values) — for showing what's stored without exposing it. */
export function listSecretKeys(): string[] {
  ensure()
  return (getDB().prepare('SELECT key FROM secrets ORDER BY key').all() as { key: string }[]).map(
    (r) => r.key
  )
}
