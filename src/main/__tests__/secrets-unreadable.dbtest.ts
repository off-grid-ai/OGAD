/**
 * A stored secret the OS key does not open, over the real encrypted database.
 *
 * On a MacBook the "Off Grid AI Safe Storage" Keychain item was replaced on 7 Dec, so two Sync pairing
 * secrets written before it could not be decrypted. Sync reads them on every status poll, and each
 * read logged a stack trace: 1,479 lines in two minutes, rotating the log. A value that cannot be
 * opened is reported as unreadable and logged once; a keychain that opens again reads again with no
 * restart, and a rewritten value clears the mark.
 * Only safeStorage (the OS Keychain boundary) is faked: it opens only what its current key wrote.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-secrets-unreadable-'))

const keychain = vi.hoisted(() => ({ key: 'first-item' }))

vi.mock('electron', () => ({
  app: { getPath: () => TMP_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`${keychain.key}:${value}`),
    decryptString: (value: Buffer) => {
      const text = value.toString()
      if (!text.startsWith(`${keychain.key}:`)) {
        throw new Error(
          'Error while decrypting the ciphertext provided to safeStorage.decryptString.'
        )
      }
      return text.slice(keychain.key.length + 1)
    }
  }
}))

afterAll(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true })
})

describe('a secret the OS key does not open', () => {
  it('is reported unreadable, and reads again once the key opens it or it is rewritten', async () => {
    const secrets = await import('../secrets')

    keychain.key = 'first-item'
    expect(secrets.setSecret('sync:pairing:old', 'shared-secret')).toBe(true)
    expect(secrets.getSecret('sync:pairing:old')).toBe('shared-secret')
    expect(secrets.isSecretUnreadable('sync:pairing:old')).toBe(false)

    // The key that wrote it is not available: a locked keychain, or a replaced item.
    keychain.key = 'second-item'
    for (let poll = 0; poll < 50; poll += 1) {
      expect(secrets.getSecret('sync:pairing:old')).toBeNull()
    }
    expect(secrets.isSecretUnreadable('sync:pairing:old')).toBe(true)

    // The keychain unlocks: the same value reads again, with no restart.
    keychain.key = 'first-item'
    expect(secrets.getSecret('sync:pairing:old')).toBe('shared-secret')
    expect(secrets.isSecretUnreadable('sync:pairing:old')).toBe(false)

    // The item was replaced for good: pairing again writes the secret under the current one.
    keychain.key = 'second-item'
    expect(secrets.getSecret('sync:pairing:old')).toBeNull()
    expect(secrets.setSecret('sync:pairing:old', 'new-shared-secret')).toBe(true)
    expect(secrets.isSecretUnreadable('sync:pairing:old')).toBe(false)
    expect(secrets.getSecret('sync:pairing:old')).toBe('new-shared-secret')
  })

  it('forgets an unreadable secret once it is deleted', async () => {
    const secrets = await import('../secrets')
    keychain.key = 'third-item'
    secrets.setSecret('sync:pairing:gone', 'value')
    keychain.key = 'fourth-item'
    expect(secrets.getSecret('sync:pairing:gone')).toBeNull()
    expect(secrets.isSecretUnreadable('sync:pairing:gone')).toBe(true)
    secrets.deleteSecret('sync:pairing:gone')
    expect(secrets.isSecretUnreadable('sync:pairing:gone')).toBe(false)
    expect(secrets.getSecret('sync:pairing:gone')).toBeNull()
  })

  it('stays unreadable when the database refuses the rewrite or the delete', async () => {
    const secrets = await import('../secrets')
    const { getDB } = await import('../database')
    keychain.key = 'fifth-item'
    secrets.setSecret('sync:pairing:stuck', 'value')
    keychain.key = 'sixth-item'
    expect(secrets.getSecret('sync:pairing:stuck')).toBeNull()

    getDB().pragma('query_only = ON')
    try {
      expect(() => secrets.setSecret('sync:pairing:stuck', 'new-value')).toThrow()
      expect(() => secrets.deleteSecret('sync:pairing:stuck')).toThrow()
      expect(() => secrets.deleteSecretsByPrefix('sync:pairing:')).toThrow()
      expect(secrets.isSecretUnreadable('sync:pairing:stuck')).toBe(true)
    } finally {
      getDB().pragma('query_only = OFF')
    }
  })
})
