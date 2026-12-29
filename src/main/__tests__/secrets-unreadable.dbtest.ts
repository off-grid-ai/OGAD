/**
 * A stored secret the OS key no longer opens, over the real encrypted database.
 *
 * On a MacBook the "Off Grid AI Safe Storage" Keychain item was replaced on 7 Dec, so two Sync pairing
 * secrets written before it could not be decrypted. Sync reads them on every status poll, and each
 * read logged a stack trace: 1,479 lines in two minutes, rotating the log. A value that cannot be
 * opened is tried and logged once, reported as unreadable, and read normally again once rewritten.
 * Only safeStorage (the OS Keychain boundary) is faked: it opens only what its current key wrote.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-secrets-unreadable-'))

const keychain = vi.hoisted(() => ({ key: 'first-item', decrypts: 0 }))

vi.mock('electron', () => ({
  app: { getPath: () => TMP_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`${keychain.key}:${value}`),
    decryptString: (value: Buffer) => {
      keychain.decrypts += 1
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

describe('a secret the OS key can no longer open', () => {
  it('is tried and logged once, reported unreadable, and readable again once rewritten', async () => {
    const secrets = await import('../secrets')

    expect(secrets.setSecret('sync:pairing:old', 'shared-secret')).toBe(true)
    expect(secrets.getSecret('sync:pairing:old')).toBe('shared-secret')
    expect(secrets.isSecretUnreadable('sync:pairing:old')).toBe(false)

    // The Keychain item is replaced: what the old item encrypted no longer opens.
    keychain.key = 'second-item'
    keychain.decrypts = 0
    for (let poll = 0; poll < 50; poll += 1) {
      expect(secrets.getSecret('sync:pairing:old')).toBeNull()
    }
    // One decrypt, so one log line: the failure is logged where the decrypt fails.
    expect(keychain.decrypts).toBe(1)
    expect(secrets.isSecretUnreadable('sync:pairing:old')).toBe(true)

    // Pairing again writes the secret under the current item.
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
})
