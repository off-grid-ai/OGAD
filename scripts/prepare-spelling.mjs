// The spelling dictionaries every Linux and Windows installer carries, in build/spelling. electron-builder runs this
// before it packs. Without them Chromium fetches one from Google the first time the app opens. They are Electron's own,
// checked against the installed Electron.
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import JSZip from 'jszip'

// Every language Chromium checks, in the version it opens, and the dictionaries' licences. The rest are older versions of
// these, and a test one (xx-XX).
const WANTED =
  /^((en-(US|GB|GB-oxendict|AU|CA)-10-1|(sh|sr|tr-TR)-4-0|(tg-TG|uk-UA)-5-0|fa-IR-9-0|(cy-GB|hy)-1-0|(?!en|sh|sr|tr|tg|uk|fa|cy|hy|xx)[\w-]+-3-0)\.bdic|LICENSE|COPYING.*)$/
const ZIP = 'hunspell_dictionaries.zip'

const require = createRequire(import.meta.url)

export default async function prepareSpelling({ electronPlatformName }) {
  if (electronPlatformName === 'darwin') return
  const { version } = require('electron/package.json')
  const sha256 = require('electron/checksums.json')[ZIP]
  const folder = path.resolve('build/spelling')
  const made = path.join(folder, 'made-from.txt')
  const from = `${sha256} ${WANTED.source}`
  if (fs.existsSync(made) && fs.readFileSync(made, 'utf8') === from) return
  const url = `https://github.com/electron/electron/releases/download/v${version}/${ZIP}`
  const reply = await fetch(url)
  if (!reply.ok) throw new Error(`${url} answered ${reply.status}`)
  const bytes = Buffer.from(await reply.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw new Error(`${url} is not the file Electron ${version} was released with`)
  const zip = await JSZip.loadAsync(bytes)
  fs.rmSync(folder, { recursive: true, force: true })
  fs.mkdirSync(folder, { recursive: true })
  const names = Object.keys(zip.files).filter((name) => WANTED.test(name))
  for (const name of names)
    fs.writeFileSync(path.join(folder, name), await zip.files[name].async('nodebuffer'))
  fs.writeFileSync(made, from)
  console.log(`[spelling] ${names.filter((name) => name.endsWith('.bdic')).length} dictionaries`)
}
