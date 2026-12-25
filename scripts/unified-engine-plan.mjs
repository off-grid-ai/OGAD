#!/usr/bin/env node
// The job list for publish-unified-engine.yml from resources/unified-engine.json, as `matrix=<json>`.
// Stops with a reason when the file names nothing to publish or a field is wrong.
import fs from 'node:fs'

const file = process.argv[2] ?? new URL('../resources/unified-engine.json', import.meta.url)
const { release, packages, minApp } = JSON.parse(fs.readFileSync(file, 'utf8'))
// Windows packages are only unpacked and uploaded, which needs no Windows machine.
const RUNNERS = { darwin: 'macos-15', linux: 'ubuntu-24.04', win32: 'ubuntu-24.04' }
const need = (ok, what) => {
  if (ok) return
  console.error(`resources/unified-engine.json: ${what}`)
  process.exit(1)
}
need(
  /^https:\/\/github\.com\/off-grid-ai\/[\w.-]+\/releases\/download\/[\w.-]+$/.test(release ?? ''),
  'release is not one of our GitHub releases'
)
need(/^\d+\.\d+\.\d+$/.test(minApp ?? ''), 'minApp must look like 0.0.66')
need(packages?.length > 0, 'no package is named')
const include = packages.map(({ platform, id, name, sha256 }) => {
  need(RUNNERS[platform], `unknown platform ${platform}`)
  need(/^[a-z0-9-]+$/.test(id ?? ''), `bad id ${id}`)
  need(/^[\w.-]+\.tar\.zst$/.test(name ?? ''), `bad file name ${name}`)
  need(/^[0-9a-f]{64}$/.test(sha256 ?? ''), `${name} has no sha256`)
  return { platform, id, sha256, minApp, runner: RUNNERS[platform], url: `${release}/${name}` }
})
console.log(`matrix=${JSON.stringify(include)}`)
