import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseUpdateInfo, resolveFiles } from 'electron-updater/out/providers/Provider'

const MERGE = path.resolve(import.meta.dirname, '../../../scripts/merge-mac-update-feed.mjs')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function feed(version: string, files: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ogad-mac-feed-'))
  roots.push(root)
  const file = path.join(root, 'latest-mac.yml')
  const records = files.map(
    (url, i) => `  - url: ${url}\n    sha512: hash-of-${url}\n    size: ${1000 + i}\n`
  )
  fs.writeFileSync(
    file,
    `version: ${version}\nfiles:\n${records.join('')}path: ${files[0]}\nsha512: hash-of-${files[0]}\nreleaseDate: '2026-12-30T00:00:00.000Z'\n`
  )
  return file
}

const ARM = ['Off-Grid-AI-Desktop-9.8.7-arm64-mac.zip', 'OffGrid-9.8.7.dmg']
const INTEL = ['Off-Grid-AI-Desktop-9.8.7-mac.zip', 'OffGrid-9.8.7-intel.dmg']
const merge = (a: string, b: string): ReturnType<typeof spawnSync> =>
  spawnSync(process.execPath, [MERGE, a, b], { encoding: 'utf8' })

/** The zip a Mac downloads, chosen by the updater's own code from the published feed. */
async function zipFor(file: string, appleSilicon: boolean): Promise<string | undefined> {
  const { MacUpdater } = await import('electron-updater/out/MacUpdater')
  const base = new URL('https://example.test/releases/')
  const info = parseUpdateInfo(fs.readFileSync(file, 'utf8'), 'latest-mac.yml', base)
  class Updater extends MacUpdater {
    static readonly forChip = MacUpdater.filterFilesForArch
  }
  const files = Updater.forChip(resolveFiles(info, base), appleSilicon)
  return files.find((entry) => entry.url.pathname.endsWith('.zip'))?.info.sha512
}

describe('one Mac update feed for both chips', () => {
  it('gives each Mac the app for its own chip', async () => {
    const release = feed('9.8.7', ARM)
    expect(merge(release, feed('9.8.7', INTEL)).status).toBe(0)

    expect(await zipFor(release, true)).toBe(`hash-of-${ARM[0]}`)
    expect(await zipFor(release, false)).toBe(`hash-of-${INTEL[0]}`)
    const text = fs.readFileSync(release, 'utf8')
    expect(text).toContain(`path: ${ARM[0]}`)
    expect(text).toContain('releaseDate:')
  })

  it('says the same when the release job runs again', () => {
    const release = feed('9.8.7', ARM)
    const intel = feed('9.8.7', INTEL)
    merge(release, intel)
    const once = fs.readFileSync(release, 'utf8')
    expect(merge(release, intel).status).toBe(0)
    expect(fs.readFileSync(release, 'utf8')).toBe(once)
  })

  it.each([
    ['another version', '9.8.8', ['Off-Grid-AI-Desktop-9.8.8-mac.zip']],
    ['an Apple silicon zip', '9.8.7', ['Off-Grid-AI-Desktop-9.8.7-arm64-mac.zip']],
    ['no zip', '9.8.7', ['OffGrid-9.8.7-intel.dmg']]
  ])('leaves the release feed alone when the Intel one has %s', (_what, version, files) => {
    const release = feed('9.8.7', ARM)
    const before = fs.readFileSync(release, 'utf8')
    expect(merge(release, feed(version, files)).status).not.toBe(0)
    expect(fs.readFileSync(release, 'utf8')).toBe(before)
  })
})
