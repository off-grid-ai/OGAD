import { DatabaseSync } from 'node:sqlite'
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
const root = process.argv[2]
const dir = path.join(root, 'BraveSoftware', 'Brave-Browser')
// Only ever replace a fixture this script made: pointed at a real config folder, it would delete
// the real browser's profiles.
const MARK = path.join(dir, '.offgrid-fixture')
if (existsSync(dir) && !existsSync(MARK)) {
  console.error(`${dir} exists and is not a fixture: refusing to replace it. Use an empty folder.`)
  process.exit(1)
}
rmSync(dir, { recursive: true, force: true })
const profiles = { Default: 'Personal', 'Profile 1': 'Work', 'Profile 2': 'Side project' }
mkdirSync(dir, { recursive: true })
writeFileSync(MARK, '')
writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ profile: { last_used: 'Default', info_cache: Object.fromEntries(Object.entries(profiles).map(([d, n]) => [d, { name: n }])) } }))
const key = pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1')
const enc = (host, value) => {
  const c = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  return Buffer.concat([Buffer.from('v10'), c.update(Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(value)])), c.final()])
}
const future = (Date.UTC(2027, 5, 1) / 1000 + 11644473600) * 1e6
const sites = {
  Default: [['localhost', 'demo_session', 'Alex%20Rivera', 0, 3], ['.github.com', 'user_session', 'x', 1, 6], ['.notion.so', 'token_v2', 'x', 1, 5], ['.linear.app', 'session', 'x', 1, 4], ['.figma.com', 'figma.authn', 'x', 1, 4], ['.wikipedia.org', 'enwikiSession', 'x', 1, 3], ['.nytimes.com', 'NYT-S', 'x', 1, 3], ['.stripe.com', 'machine_identifier', 'x', 1, 2], ['.vercel.com', 'authorization', 'x', 1, 2], ['.example.com', 'prefs', 'x', 1, 1]],
  'Profile 1': [['.atlassian.net', 'tenant.session.token', 'x', 1, 5], ['.slack.com', 'd', 'x', 1, 4], ['.zoom.us', '_zm_ssid', 'x', 1, 2]],
  'Profile 2': [['.shopify.com', '_secure_admin_session_id', 'x', 1, 3], ['.substack.com', 'substack.sid', 'x', 1, 2]]
}
for (const [prof, list] of Object.entries(sites)) {
  mkdirSync(path.join(dir, prof), { recursive: true })
  const db = new DatabaseSync(path.join(dir, prof, 'Cookies'))
  db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES('version','24');
    CREATE TABLE cookies(host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, has_expires INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, value TEXT, encrypted_value BLOB)`)
  const ins = db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?)')
  for (const [host, name, value, secure, n] of list) for (let i = 0; i < n; i++) ins.run(host, i ? `${name}_${i}` : name, '/', future, 1, secure, 0, 1, '', enc(host, value))
  db.close()
}
console.log('fixture at', dir)
