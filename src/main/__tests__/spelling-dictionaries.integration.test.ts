// Spelling works from the dictionaries the app carries, so opening the app never makes Chromium ask Google for one.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { App, Session } from 'electron'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { useOwnDictionaries } from '../spelling-dictionaries'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-spelling-'))
const profile = path.join(root, 'profile')

beforeAll(() => {
  vi.stubGlobal('process', Object.assign(process, { resourcesPath: root }))
  fs.mkdirSync(path.join(root, 'spelling'))
  for (const name of ['en-GB-10-1', 'en-US-10-1', 'es-ES-3-0', 'pt-BR-3-0'])
    fs.writeFileSync(path.join(root, 'spelling', `${name}.bdic`), name)
})
afterAll(() => {
  vi.unstubAllGlobals()
  fs.rmSync(root, { recursive: true, force: true })
})

/** Where Chromium would go for a dictionary it does not find, after the app opened in these languages. */
function open(languages: string[], askedFor = false): string {
  let from = ''
  const app = { isPackaged: true, getPath: () => profile } as unknown as App
  const session = {
    getSpellCheckerLanguages: () => languages,
    setSpellCheckerLanguages: () => undefined,
    setSpellCheckerDictionaryDownloadURL: (url: string) => (from = url)
  } as unknown as Session
  useOwnDictionaries(app, session, languages, askedFor)
  return from
}
const inProfile = (): string[] => fs.readdirSync(path.join(profile, 'Dictionaries')).sort()

it.skipIf(process.platform === 'darwin')('opens with its own dictionary and asks nobody', () => {
  expect(open(['en-GB'])).not.toContain('gvt1')
  expect(inProfile()).toEqual(['en-GB-10-1.bdic'])
  // A country without its own dictionary uses the language's usual one.
  expect(open(['en-IN', 'es-419'])).not.toContain('gvt1')
  expect(inProfile()).toEqual(['en-GB-10-1.bdic', 'en-US-10-1.bdic', 'es-ES-3-0.bdic'])
  // Danish has none here: still nobody is asked.
  expect(open(['da'])).not.toContain('gvt1')
})

it.skipIf(process.platform === 'darwin')('fetches one only when the person asks for it', () => {
  expect(open(['da'], true)).toContain('gvt1')
  expect(open(['en-US'], true)).not.toContain('gvt1')
})
