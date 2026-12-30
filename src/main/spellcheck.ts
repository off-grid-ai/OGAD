// Spell checking in text boxes (#262). Chromium's checker defaults to the computer's dictionary or
// en-US; for someone who writes in a language the app is not shown in, it underlines nearly every
// word and makes typing lag. One switch, Settings → Language → "Check spelling". Until the person
// sets it, it is on only when the app language is the computer's language and a dictionary for it
// exists, and the dictionary always follows the app language.

import { localeByCode } from '@offgrid/i18n'
import { useOwnDictionaries } from './spelling-dictionaries'

export const SPELLCHECK_SETTING_KEY = 'spellCheck'

export interface SpellcheckInputs {
  /** The person's pick; undefined until they touch the switch. */
  stored: boolean | undefined
  /** The app language code main keeps in settings ('en', 'pt', ...). */
  appLanguage: string
  /** The computer's preferred languages, best first (app.getPreferredSystemLanguages()). */
  systemLanguages: readonly string[]
  /** Chromium's dictionaries (session.availableSpellCheckerLanguages); unused on macOS. */
  available: readonly string[]
  platform: NodeJS.Platform
}

export interface SpellcheckPlan {
  enabled: boolean
  /** Dictionaries to load; empty on macOS, where the system checker picks the language itself. */
  languages: string[]
}

const primary = (tag: string): string => tag.toLowerCase().split(/[-_]/)[0] ?? ''

/** The dictionary for a language: the computer's own variant first (en-GB over en-US), then the
 *  exact tag, then any dictionary of the same language. */
function dictionaryFor(
  tag: string,
  systemLanguages: readonly string[],
  available: readonly string[]
): string | undefined {
  const lower = available.map((language) => language.toLowerCase())
  const exact = (wanted: string): string | undefined => {
    const index = lower.indexOf(wanted.toLowerCase().replace('_', '-'))
    return index >= 0 ? available[index] : undefined
  }
  const sameLanguage = systemLanguages.filter((language) => primary(language) === primary(tag))
  for (const language of [...sameLanguage, tag]) {
    const found = exact(language)
    if (found) return found
  }
  return available.find((language) => primary(language) === primary(tag))
}

export function spellcheckPlan(inputs: SpellcheckInputs): SpellcheckPlan {
  const tag = localeByCode(inputs.appLanguage)?.tag ?? inputs.appLanguage
  const writesAppLanguage = inputs.systemLanguages.some(
    (language) => primary(language) === primary(tag)
  )
  if (inputs.platform === 'darwin') {
    return { enabled: inputs.stored ?? writesAppLanguage, languages: [] }
  }
  const forApp = dictionaryFor(tag, inputs.systemLanguages, inputs.available)
  const enabled = inputs.stored ?? (writesAppLanguage && forApp !== undefined)
  // Turned on by hand with no dictionary for the app language: check the computer's language.
  const fallback = inputs.systemLanguages
    .map((language) => dictionaryFor(language, inputs.systemLanguages, inputs.available))
    .find((language) => language !== undefined)
  const language = forApp ?? fallback
  return { enabled, languages: enabled && language ? [language] : [] }
}

/** Applies the switch to the window session now; text boxes follow without a restart. */
export async function applySpellcheck(): Promise<SpellcheckPlan> {
  const [{ app, session }, { getSetting }] = await Promise.all([
    import('electron'),
    import('./database')
  ])
  const stored = getSetting<boolean | null>(SPELLCHECK_SETTING_KEY, null)
  const target = session.defaultSession
  const plan = spellcheckPlan({
    stored: typeof stored === 'boolean' ? stored : undefined,
    appLanguage: getSetting<string>('appLanguage', 'en'),
    systemLanguages: app.getPreferredSystemLanguages(),
    available: target.availableSpellCheckerLanguages,
    platform: process.platform
  })
  useOwnDictionaries(app, target, plan.languages, stored === true)
  target.setSpellCheckerEnabled(plan.enabled)
  return plan
}
