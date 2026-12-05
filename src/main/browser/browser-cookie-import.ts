import { execFile } from 'node:child_process'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import Database from 'better-sqlite3-multiple-ciphers'
import type { CookiesSetDetails, Session } from 'electron'
import { getDomain } from 'tldts'
import type {
  BrowserImportProfile,
  BrowserImportRequest,
  BrowserImportResult,
  BrowserImportSite,
  BrowserImportSource
} from '../../shared/browser-library'
import { IN_USE_MARK } from '../../shared/browser-library'

/**
 * Copies the person's sign-ins (cookies) from a Chromium browser on this computer into the
 * built-in browser, so Web Use starts signed in. Only on the person's click. The browser's own
 * cookie key comes from the system keyring (Linux), Keychain (macOS) or DPAPI (Windows); the
 * key and the cookies stay on this computer.
 */

const run = promisify(execFile)

interface BrowserSpec extends Pick<BrowserImportSource, 'id' | 'label'> {
  linux: string
  mac: string
  win: string
  /** "<name> Safe Storage" is the keyring/Keychain entry; the Keychain account is <name>. */
  keyName: string
}

const SPECS: BrowserSpec[] = [
  {
    id: 'brave',
    label: 'Brave',
    linux: 'BraveSoftware/Brave-Browser',
    mac: 'BraveSoftware/Brave-Browser',
    win: 'BraveSoftware/Brave-Browser/User Data',
    keyName: 'Brave'
  },
  {
    id: 'chrome',
    label: 'Chrome',
    linux: 'google-chrome',
    mac: 'Google/Chrome',
    win: 'Google/Chrome/User Data',
    keyName: 'Chrome'
  },
  {
    id: 'edge',
    label: 'Edge',
    linux: 'microsoft-edge',
    mac: 'Microsoft Edge',
    win: 'Microsoft/Edge/User Data',
    keyName: 'Microsoft Edge'
  },
  {
    id: 'chromium',
    label: 'Chromium',
    linux: 'chromium',
    mac: 'Chromium',
    win: 'Chromium/User Data',
    keyName: 'Chromium'
  }
]

/** Seconds between 1601-01-01 (Chromium's clock) and 1970-01-01. */
const WINDOWS_EPOCH_OFFSET_S = 11_644_473_600
/** From this cookie-database version on, each value starts with a 32-byte hash of its host. */
const HOST_PREFIX_DB_VERSION = 24
const HOST_PREFIX_BYTES = 32

function userDataDir(spec: BrowserSpec): string {
  if (process.platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', spec.mac)
  }
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), spec.win)
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), spec.linux)
}

function localState(dir: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'Local State'), 'utf8')) as Record<
      string,
      unknown
    >
  } catch {
    return {}
  }
}

/** A profile folder's cookie database, or null when it has none. */
function cookiesFile(dir: string, profileDir: string): string | null {
  if (!profileDir || profileDir.includes('..') || path.isAbsolute(profileDir)) return null
  for (const candidate of [
    path.join(dir, profileDir, 'Network', 'Cookies'),
    path.join(dir, profileDir, 'Cookies')
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** The browser's profiles that hold cookies, the one last used first. */
function profilesOf(dir: string): BrowserImportProfile[] {
  const profile = (localState(dir).profile ?? {}) as {
    last_used?: unknown
    info_cache?: Record<string, { name?: unknown }>
  }
  const named = Object.entries(profile.info_cache ?? {}).map(([folder, info]) => ({
    dir: folder,
    name: typeof info.name === 'string' && info.name ? info.name : folder
  }))
  const profiles = named.length > 0 ? named : [{ dir: 'Default', name: 'Default' }]
  const last = typeof profile.last_used === 'string' ? profile.last_used : 'Default'
  return profiles
    .filter((entry) => cookiesFile(dir, entry.dir))
    .sort((a, b) => Number(b.dir === last) - Number(a.dir === last))
}

export function importSources(): BrowserImportSource[] {
  return SPECS.map(({ id, label, ...spec }) => ({
    id,
    label,
    profiles: profilesOf(userDataDir({ id, label, ...spec }))
  })).filter((source) => source.profiles.length > 0)
}

/** The site a cookie host belongs to: its registrable domain, or the host itself. */
export function siteOf(hostKey: string): string {
  const host = hostKey.replace(/^\./, '').toLowerCase()
  return getDomain(host, { allowPrivateDomains: true }) ?? host
}

/** Sites with live cookies in a profile, most cookies first. Nothing is decrypted. */
export function importSites(sourceId: string, profileDir: string): BrowserImportSite[] {
  const spec = SPECS.find((candidate) => candidate.id === sourceId)
  const file = spec ? cookiesFile(userDataDir(spec), profileDir) : null
  if (!file) return []
  const nowS = Date.now() / 1000
  const counts = new Map<string, number>()
  for (const row of readCookies(file).rows) {
    if (row.has_expires && row.expires_utc / 1e6 - WINDOWS_EPOCH_OFFSET_S <= nowS) continue
    const site = siteOf(row.host_key)
    counts.set(site, (counts.get(site) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([site, cookies]) => ({ site, cookies }))
    .sort((a, b) => b.cookies - a.cookies || a.site.localeCompare(b.site))
}

/** The keys a Chromium browser encrypts cookie values with, by value prefix. */
export interface CookieKeys {
  /** AES-128-CBC key for "v10" values (macOS; Linux without a keyring). */
  v10?: Buffer
  /** AES-128-CBC key for "v11" values (Linux with a keyring). */
  v11?: Buffer
  /** AES-256-GCM key for "v10" values on Windows. */
  gcm?: Buffer
}

export function deriveCbcKey(password: string, iterations: number): Buffer {
  return pbkdf2Sync(password, 'saltysalt', iterations, 16, 'sha1')
}

/** One cookie value in plain text, or null when it cannot be read ("v20" is browser-bound). */
export function decryptCookieValue(
  encrypted: Buffer,
  keys: CookieKeys,
  hostPrefixed: boolean
): string | null {
  const prefix = encrypted.subarray(0, 3).toString('latin1')
  let plain: Buffer
  try {
    if (prefix === 'v10' && keys.gcm) {
      const nonce = encrypted.subarray(3, 15)
      const tag = encrypted.subarray(encrypted.length - 16)
      const decipher = createDecipheriv('aes-256-gcm', keys.gcm, nonce)
      decipher.setAuthTag(tag)
      plain = Buffer.concat([
        decipher.update(encrypted.subarray(15, encrypted.length - 16)),
        decipher.final()
      ])
    } else if (prefix === 'v10' || prefix === 'v11') {
      const key = prefix === 'v11' ? keys.v11 : keys.v10
      if (!key) return null
      const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
      plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()])
    } else {
      return null
    }
  } catch {
    return null
  }
  return (hostPrefixed ? plain.subarray(HOST_PREFIX_BYTES) : plain).toString('utf8')
}

export interface ChromiumCookieRow {
  host_key: string
  name: string
  path: string
  expires_utc: number
  has_expires: number
  is_secure: number
  is_httponly: number
  samesite: number
  /** Set on a partitioned (CHIPS) cookie: the top-level site it belongs to. Empty or absent otherwise. */
  top_frame_site_key?: string | null
}

/**
 * A partitioned cookie belongs to one top-level site, inside a frame embedded there. Electron's
 * cookies.set makes only unpartitioned cookies, so importing one would overwrite the site's own
 * cookie of the same name, a sign-in included. They are skipped: an embed's cookie is never a sign-in.
 */
export function isPartitioned(row: Pick<ChromiumCookieRow, 'top_frame_site_key'>): boolean {
  return Boolean(row.top_frame_site_key)
}

const SAME_SITE: Record<number, CookiesSetDetails['sameSite']> = {
  0: 'no_restriction',
  1: 'lax',
  2: 'strict'
}

/** A Chromium cookie row as Electron cookie details; null once it has expired. */
export function toElectronCookie(
  row: ChromiumCookieRow,
  value: string,
  nowMs: number
): CookiesSetDetails | null {
  const host = row.host_key.replace(/^\./, '')
  if (!host || !row.name) return null
  const expiresS = row.has_expires ? row.expires_utc / 1e6 - WINDOWS_EPOCH_OFFSET_S : undefined
  if (expiresS !== undefined && expiresS * 1000 <= nowMs) return null
  const secure = Boolean(row.is_secure)
  const sameSite = SAME_SITE[row.samesite] ?? 'unspecified'
  return {
    url: `${secure ? 'https' : 'http'}://${host}${row.path || '/'}`,
    name: row.name,
    value,
    ...(row.host_key.startsWith('.') ? { domain: row.host_key } : {}),
    path: row.path || '/',
    secure,
    httpOnly: Boolean(row.is_httponly),
    sameSite: sameSite === 'no_restriction' && !secure ? 'unspecified' : sameSite,
    ...(expiresS !== undefined ? { expirationDate: expiresS } : {})
  }
}

/** Reads "<name> Safe Storage" from the Secret Service with the system Python's dbus module. */
const LINUX_KEYRING_SCRIPT = `
import sys, dbus
label = sys.argv[1]
bus = dbus.SessionBus()
svc = dbus.Interface(bus.get_object('org.freedesktop.secrets', '/org/freedesktop/secrets'), 'org.freedesktop.Secret.Service')
_, session = svc.OpenSession('plain', dbus.String('', variant_level=1))
for schema in ('chrome_libsecret_os_crypt_password_v2', 'chrome_libsecret_os_crypt_password_v1'):
    unlocked, locked = svc.SearchItems({'xdg:schema': schema})
    if locked:
        svc.Unlock(locked)
        unlocked, locked = svc.SearchItems({'xdg:schema': schema})
    for item_path in unlocked:
        item = bus.get_object('org.freedesktop.secrets', item_path)
        props = dbus.Interface(item, 'org.freedesktop.DBus.Properties')
        if str(props.Get('org.freedesktop.Secret.Item', 'Label')) == label:
            secret = dbus.Interface(item, 'org.freedesktop.Secret.Item').GetSecret(session)
            sys.stdout.write(bytes(secret[2]).decode())
            sys.exit(0)
sys.exit(3)
`

const WINDOWS_DPAPI_SCRIPT =
  'Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($env:OFFGRID_DPAPI_BLOB), $null, "CurrentUser"))'

async function readKeys(spec: BrowserSpec, dir: string): Promise<CookieKeys | null> {
  if (process.platform === 'darwin') {
    const { stdout } = await run('security', [
      'find-generic-password',
      '-w',
      '-s',
      `${spec.keyName} Safe Storage`,
      '-a',
      spec.keyName
    ])
    const password = stdout.trim()
    return password ? { v10: deriveCbcKey(password, 1003) } : null
  }
  if (process.platform === 'win32') {
    const encrypted = (localState(dir).os_crypt as { encrypted_key?: unknown } | undefined)
      ?.encrypted_key
    if (typeof encrypted !== 'string') return null
    const blob = Buffer.from(encrypted, 'base64').subarray(5).toString('base64')
    const { stdout } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DPAPI_SCRIPT],
      { env: { ...process.env, OFFGRID_DPAPI_BLOB: blob } }
    )
    const key = Buffer.from(stdout.trim(), 'base64')
    return key.length === 32 ? { gcm: key } : null
  }
  // Linux: "v10" values use Chromium's fixed fallback password; "v11" the keyring's.
  const keys: CookieKeys = { v10: deriveCbcKey('peanuts', 1) }
  try {
    const { stdout } = await run('python3', [
      '-I',
      '-c',
      LINUX_KEYRING_SCRIPT,
      `${spec.keyName} Safe Storage`
    ])
    if (stdout) keys.v11 = deriveCbcKey(stdout, 1)
  } catch {
    // No keyring entry: only "v10" values can be read.
  }
  return keys
}

interface StoredCookie extends ChromiumCookieRow {
  value: string
  encrypted_value: Buffer
}

/** Windows refuses to copy a file another process holds open: the browser is still running. */
const IN_USE_CODES = new Set(['EBUSY', 'EPERM'])

/** Thrown when the browser still holds its cookie database, so it can say "quit it first". */
export class BrowserFileInUseError extends Error {
  constructor(cause: Error) {
    super(`${IN_USE_MARK} ${cause.message}`)
  }
}

/** A copy that fails because the browser holds the file becomes a `BrowserFileInUseError`. */
export function copyHeldFile(from: string, to: string, copy = copyFileSync): void {
  try {
    copy(from, to)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && IN_USE_CODES.has(code)) throw new BrowserFileInUseError(error as Error)
    throw error
  }
}

function readCookies(file: string): { rows: StoredCookie[]; hostPrefixed: boolean } {
  // The browser holds its database open: read a private copy, with its write-ahead log.
  const scratch = mkdtempSync(path.join(tmpdir(), 'offgrid-cookie-import-'))
  try {
    const copy = path.join(scratch, 'Cookies')
    copyHeldFile(file, copy)
    for (const suffix of ['-wal', '-journal']) {
      if (existsSync(file + suffix)) copyHeldFile(file + suffix, copy + suffix)
    }
    const db = new Database(copy)
    try {
      const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        { value: string } | undefined
      // Older databases have no partition column: every cookie there is unpartitioned.
      const columns = db.prepare('PRAGMA table_info(cookies)').all() as { name: string }[]
      const partition = columns.some((column) => column.name === 'top_frame_site_key')
        ? ', top_frame_site_key'
        : ''
      const rows = db
        .prepare(
          `SELECT host_key, name, path, expires_utc, has_expires, is_secure, is_httponly, samesite, value, encrypted_value${partition} FROM cookies`
        )
        .all() as StoredCookie[]
      return { rows, hostPrefixed: Number(meta?.value ?? 0) >= HOST_PREFIX_DB_VERSION }
    } finally {
      db.close()
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * What one import comes to. Nothing imported because the values are locked to the other browser, or
 * because its key could not be read (Linux with no keyring entry), says why: never "0 sites".
 */
export function importOutcome(counts: {
  imported: number
  skipped: number
  sites: number
  browserBound: number
  keyMissing: number
}): BrowserImportResult {
  if (counts.imported === 0 && counts.keyMissing > 0) return { ok: false, reason: 'no_key' }
  if (counts.imported === 0 && counts.browserBound > 0) {
    return { ok: false, reason: 'locked_by_browser' }
  }
  return { ok: true, imported: counts.imported, skipped: counts.skipped, sites: counts.sites }
}

export async function importBrowserCookies(
  request: BrowserImportRequest,
  session: Session,
  now: () => number = Date.now
): Promise<BrowserImportResult> {
  const spec = SPECS.find((candidate) => candidate.id === request.sourceId)
  const dir = spec ? userDataDir(spec) : ''
  const file = spec ? cookiesFile(dir, request.profileDir) : null
  if (!spec || !file) return { ok: false, reason: 'not_found' }
  const wanted = request.sites ? new Set(request.sites) : null
  try {
    const keys = await readKeys(spec, dir).catch(() => null)
    if (!keys) return { ok: false, reason: 'no_key' }
    const { rows, hostPrefixed } = readCookies(file)
    let imported = 0
    let skipped = 0
    let browserBound = 0
    let keyMissing = 0
    const sites = new Set<string>()
    for (const row of rows) {
      const site = siteOf(row.host_key)
      if (wanted && !wanted.has(site)) continue
      if (isPartitioned(row)) {
        skipped++
        continue
      }
      const encrypted = Buffer.from(row.encrypted_value)
      const value =
        encrypted.length > 0 ? decryptCookieValue(encrypted, keys, hostPrefixed) : row.value
      if (value === null) {
        const prefix = encrypted.subarray(0, 3).toString('latin1')
        if (prefix === 'v20') browserBound++
        if (prefix === 'v11' && !keys.v11) keyMissing++
        skipped++
        continue
      }
      const details = toElectronCookie(row, value, now())
      if (!details) {
        skipped++
        continue
      }
      try {
        await session.cookies.set(details)
        imported++
        sites.add(site)
      } catch {
        skipped++
      }
    }
    await session.cookies.flushStore()
    return importOutcome({ imported, skipped, sites: sites.size, browserBound, keyMissing })
  } catch (error) {
    if (error instanceof BrowserFileInUseError) return { ok: false, reason: 'in_use' }
    const detail = (error as Error).message
    console.warn(`[browser-import] failed source=${request.sourceId} detail=${detail}`)
    return { ok: false, reason: 'failed', detail }
  }
}
