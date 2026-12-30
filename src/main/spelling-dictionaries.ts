// Chromium fetches spelling dictionaries from Google by itself, the first time a window opens. The app carries the ones
// for its own languages (scripts/prepare-spelling.mjs) and puts them where Chromium looks first. Google is asked only
// when the person turns "Check spelling" on in a language the app has no dictionary for. macOS has its own checker.
import type { App, Session } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

const GOOGLE = 'https://redirector.gvt1.com/edgedl/chrome/dict/'
/** Nothing listens here, so a fetch nobody asked for goes nowhere. */
const NOWHERE = 'http://127.0.0.1:9/'
/** The dictionary Chromium uses for a language given without its country, or for a country without its own. */
const USUAL: Record<string, string> = { en: 'en-US', pt: 'pt-BR' }

/** The app's own dictionary file for a language, as Chromium names it (en-US-10-1.bdic). */
function shippedFile(language: string, shipped: readonly string[]): string | undefined {
  const primary = language.split('-')[0] ?? language
  // Portugal's Portuguese and Oxford English are dictionaries of their own, so never swapped for another.
  if (/^(pt-pt|en-gb-oxendict)$/i.test(language)) return undefined
  const starting = (tag: string): string | undefined =>
    shipped.find((name) => name.toLowerCase().startsWith(`${tag.toLowerCase()}-`))
  return starting(language) ?? starting(USUAL[primary] ?? primary)
}

/** Puts the app's dictionaries for these languages in the profile; false when it has none for one of them. */
export function placeDictionaries(
  languages: readonly string[],
  shippedDir: string,
  profile: string
): boolean {
  const shipped = fs.existsSync(shippedDir)
    ? fs.readdirSync(shippedDir).filter((name) => name.endsWith('.bdic'))
    : []
  const target = path.join(profile, 'Dictionaries')
  let all = true
  for (const language of languages) {
    const file = shippedFile(language, shipped)
    if (!file) all = false
    else if (!fs.existsSync(path.join(target, file))) {
      fs.mkdirSync(target, { recursive: true })
      fs.copyFileSync(path.join(shippedDir, file), path.join(target, file))
    }
  }
  return all
}

/** Before a session loads dictionaries: the app's own are in place, and Google is asked only for one asked for. */
export function useOwnDictionaries(
  app: App,
  session: Session,
  languages: readonly string[] = session.getSpellCheckerLanguages(),
  askedFor = false
): void {
  if (process.platform === 'darwin') return
  const shippedDir = app.isPackaged
    ? path.join(process.resourcesPath, 'spelling')
    : path.join(app.getAppPath(), 'build', 'spelling')
  let own = false
  try {
    own = placeDictionaries(languages, shippedDir, app.getPath('userData'))
  } catch (error) {
    console.warn('[spellcheck] dictionaries not placed', error)
  }
  session.setSpellCheckerDictionaryDownloadURL(askedFor && !own ? GOOGLE : NOWHERE)
  // Chromium has looked for its languages' files by now, and looks again only for a changed list.
  session.setSpellCheckerLanguages([])
  if (own || askedFor) session.setSpellCheckerLanguages([...languages])
}
