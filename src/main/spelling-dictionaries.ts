// Chromium fetches spelling dictionaries from Google by itself, the first time a window opens. The app carries every one
// it knows (scripts/prepare-spelling.mjs) and puts them where Chromium looks first, so Google is never asked. macOS has
// its own checker.
import type { App, Session } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

/** Nothing listens here, so a fetch nobody asked for goes nowhere. */
const NOWHERE = 'http://127.0.0.1:9/'
/** The dictionary Chromium opens for a language given without its country, where it has several. */
const USUAL: Record<string, string> = { en: 'en-US', pt: 'pt-BR' }

/** The app's own dictionary file for a language, as Chromium names it (en-US-10-1.bdic): the one Chromium opens. */
function shippedFile(language: string, shipped: readonly string[]): string | undefined {
  const tag = language.toLowerCase()
  const primary = tag.split('-')[0] ?? tag
  const named = (wanted: string): string | undefined =>
    shipped.find((name) => name.toLowerCase().replace(/-\d+-\d+\.bdic$/, '') === wanted)
  // Each other language has one country's dictionary: Danish is da-DK, and all Spanish is es-ES.
  return (
    named(tag) ??
    named(USUAL[primary]?.toLowerCase() ?? primary) ??
    shipped.find((name) => name.toLowerCase().startsWith(`${primary}-`))
  )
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

/** Before a session loads dictionaries: the app's own are in place, and nothing is fetched. */
export function useOwnDictionaries(
  app: App,
  session: Session,
  languages: readonly string[] = session.getSpellCheckerLanguages()
): void {
  if (process.platform === 'darwin') return
  const shippedDir = app.isPackaged
    ? path.join(process.resourcesPath, 'spelling')
    : path.join(app.getAppPath(), 'build', 'spelling')
  session.setSpellCheckerDictionaryDownloadURL(NOWHERE)
  let own = false
  try {
    own = placeDictionaries(languages, shippedDir, app.getPath('userData'))
  } catch (error) {
    console.warn('[spellcheck] dictionaries not placed', error)
  }
  // Chromium has looked for its languages' files by now, and looks again only for a changed list.
  session.setSpellCheckerLanguages([])
  if (own) session.setSpellCheckerLanguages([...languages])
}
