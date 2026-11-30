import { useCallback, useEffect, useState } from 'react'
import {
  REASONING_BUDGET_AUTO,
  reasoningBudgetLabel,
  thinkingEffortOf,
  thinkingEffortsWithin,
  type ThinkingEffort
} from '@offgrid/models'
import { Segmented } from '@offgrid/operator-ui/operator/segmented'
import { Switch } from '@offgrid/operator-ui/operator/animate/switch'
import { SettingsRow } from './SettingsRow'
import { DEFAULT_CTX_SIZE } from '../../../shared/llm-defaults'
import { budgetChange, thinkingBudgetOptions } from '../../../shared/text-settings-rules'
import {
  DISPLAY_SETTINGS_INVALIDATED_EVENT,
  LLM_SETTINGS_INVALIDATED_EVENT,
  invalidateDisplaySettings,
  invalidateLlmSettings
} from '@renderer/lib/settings-invalidation'

type BudgetSettings = {
  ctxSize?: number
  maxTokens?: number
  reasoningBudget?: number
  contextWindow?: { tokens: number }
}

const EFFORT_HINTS: Record<ThinkingEffort, string> = {
  off: 'Answers straight away, with no thinking first.',
  light: 'Thinks briefly, then answers.',
  standard: 'Thinks through most questions before answering.',
  deep: 'Thinks at length on hard questions.',
  unlimited: 'Thinks for as long as it wants. It can use the whole reply thinking.'
}

/**
 * Settings > Chat: how chat answers, in plain words.
 *
 * Thinking effort is not a setting of its own. It writes the composer's Thinking switch and the
 * Model settings thinking budget, and reads its level back from them, so the three always agree.
 */
export function ChatSettingsSection(): React.JSX.Element {
  const [llm, setLlm] = useState<BudgetSettings>({})
  const [thinking, setThinking] = useState(false)
  const [suggestions, setSuggestions] = useState(true)

  const refresh = useCallback((): void => {
    void window.api
      .getLlmSettings()
      .then((next: BudgetSettings) => setLlm(next))
      .catch(() => {})
    void window.api
      .getSettings()
      .then((settings) => {
        setThinking(settings.composerThinking === true)
        setSuggestions(settings.chatSuggestions !== false)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    refresh()
    window.addEventListener(LLM_SETTINGS_INVALIDATED_EVENT, refresh)
    window.addEventListener(DISPLAY_SETTINGS_INVALIDATED_EVENT, refresh)
    return () => {
      window.removeEventListener(LLM_SETTINGS_INVALIDATED_EVENT, refresh)
      window.removeEventListener(DISPLAY_SETTINGS_INVALIDATED_EVENT, refresh)
    }
  }, [refresh])

  // The budget lives inside the active model's window, as in Model settings.
  const budgetSettings: BudgetSettings = {
    ...llm,
    ctxSize: llm.contextWindow?.tokens ?? llm.ctxSize ?? DEFAULT_CTX_SIZE
  }
  const budget = llm.reasoningBudget ?? REASONING_BUDGET_AUTO
  const effort = thinkingEffortOf(thinking, budget)
  const levels = thinkingEffortsWithin(thinkingBudgetOptions(budgetSettings))

  const chooseEffort = (id: string): void => {
    const level = levels.find((candidate) => candidate.effort === id)
    if (!level) return
    setThinking(level.thinking)
    const writes: Promise<unknown>[] = [
      Promise.resolve(window.api.saveSetting('composerThinking', level.thinking))
    ]
    // Off keeps the budget, so turning thinking back on in the composer restores it.
    if (level.thinking) {
      setLlm((previous) => ({ ...previous, reasoningBudget: level.budget }))
      writes.push(
        Promise.resolve(
          window.api.setLlmSettings(budgetChange(budgetSettings, { reasoningBudget: level.budget }))
        )
      )
    }
    void Promise.all(writes)
      .then(() => {
        invalidateLlmSettings()
        invalidateDisplaySettings()
      })
      .catch(() => refresh())
  }

  const toggleSuggestions = (on: boolean): void => {
    setSuggestions(on)
    void Promise.resolve(window.api.saveSetting('chatSuggestions', on))
      .then(() => invalidateDisplaySettings())
      .catch(() => setSuggestions(!on))
  }

  return (
    <div className="space-y-4">
      <SettingsRow
        label="Thinking effort"
        hint={
          effort
            ? EFFORT_HINTS[effort]
            : `Custom: thinks up to ${reasoningBudgetLabel(budget)}, set in Model settings.`
        }
      >
        <Segmented
          label="Thinking effort"
          size="sm"
          value={effort ?? ''}
          onValueChange={chooseEffort}
          options={levels.map((level) => ({ id: level.effort, label: level.label }))}
        />
      </SettingsRow>
      <SettingsRow
        label="Suggest a next message"
        hint="After each answer, offer a message you might send next."
        controlId="chat-suggestions"
        inline
      >
        <Switch id="chat-suggestions" checked={suggestions} onCheckedChange={toggleSuggestions} />
      </SettingsRow>
    </div>
  )
}
