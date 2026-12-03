import { describe, expect, it } from 'vitest'
import { spellcheckPlan, type SpellcheckInputs } from '../spellcheck'

// A slice of Chromium's hunspell list on Windows and Linux.
const CHROMIUM = ['de-DE', 'en-AU', 'en-GB', 'en-US', 'hu', 'pt-BR', 'pt-PT', 'tr']

const plan = (inputs: Partial<SpellcheckInputs>): ReturnType<typeof spellcheckPlan> =>
  spellcheckPlan({
    stored: undefined,
    appLanguage: 'en',
    systemLanguages: ['en-US'],
    available: CHROMIUM,
    platform: 'win32',
    ...inputs
  })

describe('spell checking', () => {
  it('stays off for someone who writes in a language the app is not shown in (#262)', () => {
    // Hungarian is not an app language, so the app shows English; an en-US checker would underline
    // nearly every Hungarian word and make typing lag.
    expect(plan({ systemLanguages: ['hu-HU'] })).toEqual({ enabled: false, languages: [] })
  })

  it('is on with the dictionary of the app language when that is the computer language', () => {
    expect(plan({ appLanguage: 'de', systemLanguages: ['de-DE', 'en-US'] })).toEqual({
      enabled: true,
      languages: ['de-DE']
    })
  })

  it("prefers the computer's own variant of the language", () => {
    expect(plan({ systemLanguages: ['en-GB'] }).languages).toEqual(['en-GB'])
    // Portuguese is shown as pt-BR; a computer set to Portugal keeps its own dictionary.
    expect(plan({ appLanguage: 'pt', systemLanguages: ['pt-PT'] }).languages).toEqual(['pt-PT'])
  })

  it('stays off when no dictionary exists for the app language', () => {
    expect(plan({ appLanguage: 'ja', systemLanguages: ['ja-JP'] })).toEqual({
      enabled: false,
      languages: []
    })
  })

  it("follows the person's pick over the default", () => {
    expect(plan({ stored: false }).enabled).toBe(false)
    // Turned on by hand with no dictionary for the app language: check the computer's language.
    expect(plan({ stored: true, appLanguage: 'ja', systemLanguages: ['hu-HU'] })).toEqual({
      enabled: true,
      languages: ['hu']
    })
  })

  it('leaves the language to macOS, which detects it as you type', () => {
    expect(
      plan({ platform: 'darwin', available: [], appLanguage: 'tr', systemLanguages: ['tr-TR'] })
    ).toEqual({ enabled: true, languages: [] })
    expect(plan({ platform: 'darwin', available: [], systemLanguages: ['hu-HU'] }).enabled).toBe(
      false
    )
  })
})
