// Spelling works from the dictionaries the app carries, so opening the app never makes Chromium ask Google for one.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { App, Session } from 'electron'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { useOwnDictionaries } from '../spelling-dictionaries'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-spelling-'))
const profile = path.join(root, 'profile')

const resourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')

beforeAll(() => {
  // Another test file in the same worker can leave this read-only, so it's defined, not assigned.
  Object.defineProperty(process, 'resourcesPath', {
    value: root,
    configurable: true,
    writable: true
  })
  fs.mkdirSync(path.join(root, 'spelling'))
  for (const name of [
    'da-DK-3-0',
    'en-GB-10-1',
    'en-GB-oxendict-10-1',
    'en-US-10-1',
    'es-ES-3-0',
    'pt-BR-3-0',
    'pt-PT-3-0'
  ])
    fs.writeFileSync(path.join(root, 'spelling', `${name}.bdic`), name)
})
afterAll(() => {
  if (resourcesPath) Object.defineProperty(process, 'resourcesPath', resourcesPath)
  else Reflect.deleteProperty(process, 'resourcesPath')
  fs.rmSync(root, { recursive: true, force: true })
})

/** The dictionaries in the profile once a session opened in these languages, and where Chromium would fetch others. */
function open(languages: string[]): { from: string; opened: string[]; checks: string[] } {
  fs.rmSync(profile, { recursive: true, force: true })
  let from = ''
  let checks: string[] = []
  const app = { isPackaged: true, getPath: () => profile } as unknown as App
  const session = {
    getSpellCheckerLanguages: () => languages,
    setSpellCheckerLanguages: (now: string[]) => (checks = now),
    setSpellCheckerDictionaryDownloadURL: (url: string) => (from = url)
  } as unknown as Session
  useOwnDictionaries(app, session)
  const folder = path.join(profile, 'Dictionaries')
  return { from, checks, opened: fs.existsSync(folder) ? fs.readdirSync(folder).sort() : [] }
}

// What Chromium itself opens for each of these.
it.skipIf(process.platform === 'darwin').each([
  ['en', 'en-US-10-1'],
  ['en-GB', 'en-GB-10-1'],
  ['en-GB-oxendict', 'en-GB-oxendict-10-1'],
  ['en-IN', 'en-US-10-1'],
  ['pt', 'pt-BR-3-0'],
  ['pt-PT', 'pt-PT-3-0'],
  ['es-419', 'es-ES-3-0'],
  ['da', 'da-DK-3-0']
])('%s is checked with %s, and nobody is asked for it', (language, dictionary) => {
  const { from, opened, checks } = open([language])
  expect(opened).toEqual([`${dictionary}.bdic`])
  expect(checks).toEqual([language])
  expect(from).toMatch(/^http:\/\/127\.0\.0\.1/)
})
