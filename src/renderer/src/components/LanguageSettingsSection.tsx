import { useEffect, useRef, useState } from 'react'
import { LOCALES, replyLanguageEnabled, resolveLocale, t } from '@offgrid/i18n'
import { Switch } from '@offgrid/operator-ui/operator/animate/switch'
import { persistToggle } from '../lib/persist-toggle'
import { SettingsRow } from './SettingsRow'
import { SettingsSelect, type SettingsSelectOption } from './SettingsSelect'
import {
  onLanguageChanged,
  pickedLanguage,
  setPickedLanguage,
  systemLanguages
} from '../lib/app-language'

const COMPUTER = 'system'

/**
 * The language list: the computer's language or any shipped one, each in its own name. The pick applies at
 * once. Settings → Language and the first onboarding step both show it.
 */
export function LanguageSelect({ id }: { id: string }): React.JSX.Element {
  const [value, setValue] = useState(() => pickedLanguage() ?? COMPUTER)
  const computer = resolveLocale(systemLanguages())
  const options: SettingsSelectOption<string>[] = [
    { value: COMPUTER, label: t('Computer language'), hint: computer.name },
    ...LOCALES.map((locale) => ({
      value: locale.code,
      label: locale.name,
      hint: locale.english
    }))
  ]
  return (
    <SettingsSelect<string>
      id={id}
      label="App language"
      value={value}
      options={options}
      onValueChange={(next) => {
        setValue(next)
        setPickedLanguage(next === COMPUTER ? null : next)
      }}
    />
  )
}

/**
 * "Reply in my language": opt-in, off until the person turns it on. Off, the model answers in the
 * language they write in. Main adds the one prompt line (@offgrid/i18n replyLanguageLine).
 */
function ReplyLanguageToggle(): React.JSX.Element {
  const [on, setOn] = useState(false)
  useEffect(() => {
    void Promise.resolve(window.api.getSettings())
      .then((settings) => {
        const stored = settings.replyInAppLanguage
        setOn(replyLanguageEnabled('', typeof stored === 'boolean' ? stored : null))
      })
      .catch(() => {})
  }, [])
  return (
    <SettingsRow
      label="Reply in my language"
      hint="The AI always answers in the app language, even when you write in another language."
      controlId="reply-language"
      inline
    >
      <Switch
        id="reply-language"
        checked={on}
        onCheckedChange={(next) =>
          void persistToggle(next, on, setOn, (value) =>
            window.api.saveSetting('replyInAppLanguage', value)
          )
        }
      />
    </SettingsRow>
  )
}

/**
 * "Check spelling": main decides the default (on when the app language is the computer's language and has a
 * dictionary) and applies the switch to the window at once, matching the dictionary to the app language.
 */
function SpellcheckToggle(): React.JSX.Element {
  const [on, setOn] = useState(false)
  // Bumped by every read and every flip: a read applies only if nothing newer happened since it began.
  const turn = useRef(0)
  useEffect(() => {
    const read = (): void => {
      const mine = ++turn.current
      void Promise.resolve(window.api.spellcheckEnabled())
        .then((value) => {
          if (mine === turn.current) setOn(value)
        })
        .catch(() => {})
    }
    read()
    // A new app language can change the default: read again once main has it (sent before this fires).
    return onLanguageChanged(read)
  }, [])
  return (
    <SettingsRow
      label="Check spelling"
      hint="Underlines misspelt words as you type, in the app language."
      controlId="spell-check"
      inline
    >
      <Switch
        id="spell-check"
        checked={on}
        onCheckedChange={(next) => {
          turn.current++
          void persistToggle(next, on, setOn, (value) =>
            window.api.saveSetting('spellCheck', value)
          )
        }}
      />
    </SettingsRow>
  )
}

/** Settings → Language. */
export function LanguageSettingsSection(): React.JSX.Element {
  return (
    <>
      <SettingsRow label="App language" controlId="app-language" inline>
        <LanguageSelect id="app-language" />
      </SettingsRow>
      <ReplyLanguageToggle />
      <SpellcheckToggle />
    </>
  )
}
