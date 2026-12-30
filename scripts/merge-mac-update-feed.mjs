#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Node executes this release script directly. */
// Adds the Intel build's files to the release's one Mac update feed (latest-mac.yml):
//   merge-mac-update-feed.mjs <latest-mac.yml> <intel-feed.yml>
// electron-updater reads the same feed on every Mac: Apple silicon takes the files with "arm64" in their name, an
// Intel Mac takes the ones without. The Apple silicon zip stays first and stays the feed's primary file.
import fs from 'node:fs'

const [, , feedPath, intelPath] = process.argv
if (!feedPath || !intelPath) {
  console.error('usage: merge-mac-update-feed.mjs <latest-mac.yml> <intel-feed.yml>')
  process.exit(2)
}

const RECORD = /^ {2}- url: *(.+)\n(?: {4}.+\n)+/gm

function read(file) {
  const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  const version = source.match(/^version: *(.+)$/m)?.[1]
  const files = [...source.matchAll(RECORD)].map((match) => ({
    url: match[1].trim().replace(/^(['"])(.*)\1$/, '$2'),
    text: match[0]
  }))
  if (!version || !files.length) throw new Error(`${file} is not a Mac update feed`)
  return { source, version, files }
}

const feed = read(feedPath)
const intel = read(intelPath)
if (feed.version !== intel.version) {
  throw new Error(`the feeds are for different versions: ${feed.version} and ${intel.version}`)
}
const isZip = (file) => file.url.endsWith('.zip')
const forArm = (file) => file.url.includes('arm64')
if (!feed.files.some((file) => isZip(file) && forArm(file))) {
  throw new Error('the release feed has no Apple silicon zip')
}
if (!intel.files.some(isZip) || intel.files.some(forArm)) {
  throw new Error('the Intel feed needs a zip, and no file with "arm64" in its name')
}
// Run again on a merged feed: the Intel files replace themselves.
const names = new Set(intel.files.map((file) => file.url))
const kept = feed.files.filter((file) => !names.has(file.url))
if (kept.some((file) => isZip(file) && !forArm(file))) {
  throw new Error('the release feed already names another Intel zip')
}
const first = feed.source.indexOf(feed.files[0].text)
const last = feed.files.at(-1)
const end = feed.source.lastIndexOf(last.text) + last.text.length
const records = [...kept, ...intel.files].map((file) => file.text).join('')
fs.writeFileSync(feedPath, feed.source.slice(0, first) + records + feed.source.slice(end))
console.log(
  `[mac-feed] ${feed.version}: ${[...kept, ...intel.files].map((file) => file.url).join(', ')}`
)
