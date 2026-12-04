import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  decryptCookieValue,
  deriveCbcKey,
  siteOf,
  toElectronCookie,
  importOutcome,
  isPartitioned,
  copyHeldFile,
  BrowserFileInUseError,
  type ChromiumCookieRow
} from '../browser-cookie-import'

/** Encrypts a value the way Chromium does on Linux and macOS. */
function chromiumCbc(prefix: 'v10' | 'v11', key: Buffer, value: string, host?: string): Buffer {
  const plain = host
    ? Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(value)])
    : Buffer.from(value)
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  return Buffer.concat([Buffer.from(prefix), cipher.update(plain), cipher.final()])
}

const row = (over: Partial<ChromiumCookieRow> = {}): ChromiumCookieRow => ({
  host_key: '.example.com',
  name: 'sid',
  path: '/',
  // 2100-01-01 in microseconds since 1601-01-01.
  expires_utc: (4_102_444_800 + 11_644_473_600) * 1e6,
  has_expires: 1,
  is_secure: 1,
  is_httponly: 1,
  samesite: 1,
  ...over
})

describe('decryptCookieValue', () => {
  it('reads a Linux keyring value with the host hash in front', () => {
    const key = deriveCbcKey('keyring-secret', 1)
    const encrypted = chromiumCbc('v11', key, 'abc123', '.example.com')
    expect(decryptCookieValue(encrypted, { v11: key }, true)).toBe('abc123')
  })

  it('reads a macOS value from an older database without the host hash', () => {
    const key = deriveCbcKey('keychain-password', 1003)
    const encrypted = chromiumCbc('v10', key, 'token=xyz')
    expect(decryptCookieValue(encrypted, { v10: key }, false)).toBe('token=xyz')
  })

  it('reads a Windows AES-GCM value', () => {
    const key = randomBytes(32)
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    const body = Buffer.concat([cipher.update('win-value'), cipher.final()])
    const encrypted = Buffer.concat([Buffer.from('v10'), nonce, body, cipher.getAuthTag()])
    expect(decryptCookieValue(encrypted, { gcm: key }, false)).toBe('win-value')
  })

  it('gives up on a browser-bound value and on a wrong key', () => {
    expect(decryptCookieValue(Buffer.from('v20abcdefabcdefabcdef'), {}, false)).toBeNull()
    const encrypted = chromiumCbc('v11', deriveCbcKey('right', 1), 'secret')
    expect(decryptCookieValue(encrypted, { v11: deriveCbcKey('wrong', 1) }, false)).not.toBe(
      'secret'
    )
  })
})

describe('toElectronCookie', () => {
  const now = Date.UTC(2026, 11, 4)

  it('keeps a domain cookie with its expiry and flags', () => {
    expect(toElectronCookie(row(), 'v', now)).toEqual({
      url: 'https://example.com/',
      name: 'sid',
      value: 'v',
      domain: '.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      expirationDate: 4_102_444_800
    })
  })

  it('keeps a host-only session cookie without a domain or expiry', () => {
    const cookie = toElectronCookie(
      row({ host_key: 'app.example.com', has_expires: 0, is_secure: 0, samesite: -1 }),
      'v',
      now
    )
    expect(cookie).toMatchObject({ url: 'http://app.example.com/', sameSite: 'unspecified' })
    expect(cookie).not.toHaveProperty('domain')
    expect(cookie).not.toHaveProperty('expirationDate')
  })

  it('drops an expired cookie', () => {
    const past = (1_600_000_000 + 11_644_473_600) * 1e6
    expect(toElectronCookie(row({ expires_utc: past }), 'v', now)).toBeNull()
  })

  it('never sends SameSite=None without Secure', () => {
    expect(toElectronCookie(row({ samesite: 0, is_secure: 0 }), 'v', now)?.sameSite).toBe(
      'unspecified'
    )
  })
})

describe('siteOf', () => {
  it('groups a cookie host under its registrable domain', () => {
    expect(siteOf('.github.com')).toBe('github.com')
    expect(siteOf('gist.github.com')).toBe('github.com')
    expect(siteOf('.bbc.co.uk')).toBe('bbc.co.uk')
    expect(siteOf('localhost')).toBe('localhost')
  })
})

describe('importOutcome', () => {
  const none = { imported: 0, skipped: 12, sites: 0, browserBound: 0, keyMissing: 0 }

  it('asks for the key when a missing keyring entry blocked every value, never "0 sites"', () => {
    expect(importOutcome({ ...none, keyMissing: 12 })).toEqual({ ok: false, reason: 'no_key' })
  })

  it('says the browser keeps them locked when every value is browser-bound', () => {
    expect(importOutcome({ ...none, browserBound: 12 })).toEqual({
      ok: false,
      reason: 'locked_by_browser'
    })
  })

  it('counts a partial import as done, with what was skipped', () => {
    expect(importOutcome({ ...none, imported: 30, sites: 4, keyMissing: 2 })).toEqual({
      ok: true,
      imported: 30,
      skipped: 12,
      sites: 4
    })
  })
})

describe('isPartitioned', () => {
  it('skips a cookie that belongs to one top-level site, so it never overwrites that site’s own', () => {
    expect(isPartitioned({ top_frame_site_key: 'https://example.com' })).toBe(true)
  })

  it('imports an unpartitioned cookie, and every cookie of a database with no partition column', () => {
    expect(isPartitioned({ top_frame_site_key: '' })).toBe(false)
    expect(isPartitioned({ top_frame_site_key: null })).toBe(false)
    expect(isPartitioned({})).toBe(false)
  })
})

describe('copyHeldFile', () => {
  const refuse = (code: string) => (): void => {
    throw Object.assign(new Error(`${code}: resource busy or locked, copyfile`), { code })
  }

  it('reports a file the running browser holds (Windows EBUSY / EPERM) as in use', () => {
    for (const code of ['EBUSY', 'EPERM']) {
      expect(() => copyHeldFile('Cookies', 'copy', refuse(code))).toThrow(BrowserFileInUseError)
    }
  })

  it('passes any other copy failure through unchanged', () => {
    expect(() => copyHeldFile('Cookies', 'copy', refuse('ENOENT'))).toThrow(/^ENOENT/)
  })
})
