import { useEffect, useState } from 'react'
import {
  REASONING_BUDGET_AUTO,
  reasoningBudgetLabel,
  thinkingEffortOf,
  thinkingEffortsFor,
  type ThinkingEffort,
  type ThinkingSupport
} from '@offgrid/models'
import { Segmented } from '@offgrid/operator-ui/operator/segmented'
import { SettingsRow as Row } from './SettingsRow'
import { LLM_SETTINGS_INVALIDATED_EVENT } from '@renderer/lib/settings-invalidation'

const EFFORT_HINTS: Record<ThinkingEffort, string> = {
  off: 'answers straight away, with no thinking first.',
  on: 'thinks before answering, for as long as it chooses.',
  light: 'thinks briefly, then answers.',
  standard: 'thinks through most questions before answering.',
  deep: 'thinks at length on hard questions.',
  unlimited: 'thinks for as long as it wants. It can use the whole reply thinking.'
}

/** How the active text model takes thinking, re-read whenever the model or its settings change.
 *  Null until known. */
export function useThinkingSupport(): ThinkingSupport | null {
  const [support, setSupport] = useState<ThinkingSupport | null>(null)
  useEffect(() => {
    const refresh = (): void => {
      void Promise.resolve((window.api as Partial<typeof window.api>).getThinkingSupport?.())
        .then((next) => setSupport(next ?? { kind: 'budget' }))
        .catch(() => setSupport({ kind: 'budget' }))
    }
    refresh()
    window.addEventListener(LLM_SETTINGS_INVALIDATED_EVENT, refresh)
    return () => window.removeEventListener(LLM_SETTINGS_INVALIDATED_EVENT, refresh)
  }, [])
  return support
}

/**
 * Thinking effort, in plain words, for the active model only.
 *
 * Not a setting of its own: each level is the model's thinking switch plus its thinking budget, the
 * same two values the composer's Thinking button and the Thinking budget row use, and the level is
 * read back from them. The levels are the ones this model takes (shared rule in @offgrid/models).
 */
export function ThinkingEffortRow({
  support,
  modelName,
  thinking,
  budget,
  allowedBudgets,
  onChange
}: {
  support: ThinkingSupport
  modelName: string | null
  /** The model's thinking switch; undefined = never set for it. */
  thinking: boolean | undefined
  budget: number | undefined
  /** The Thinking budget row's own options, so both rows apply one ceiling. */
  allowedBudgets: readonly number[]
  onChange: (patch: { thinking: boolean; reasoningBudget?: number }) => void
}): React.JSX.Element {
  // A model nobody has chosen for yet follows the composer's old app-wide switch.
  const [legacyThinking, setLegacyThinking] = useState(false)
  useEffect(() => {
    void Promise.resolve(window.api.getSettings())
      .then((settings) => setLegacyThinking(settings.composerThinking === true))
      .catch(() => {})
  }, [])
  const name = modelName ?? 'This model'
  const levels = thinkingEffortsFor(support, allowedBudgets)
  const current = budget ?? REASONING_BUDGET_AUTO
  const effort = thinkingEffortOf(levels, thinking ?? legacyThinking, current)

  if (levels.length === 0) {
    return (
      <Row
        inline
        label="Thinking effort"
        hint={`${name} answers straight away; it does not think first.`}
      >
        <span className="text-xs text-neutral-200">Not available</span>
      </Row>
    )
  }
  return (
    <Row
      inline
      label="Thinking effort"
      hint={`${name} ${
        effort
          ? EFFORT_HINTS[effort]
          : `thinks up to ${reasoningBudgetLabel(current)}, set in Thinking budget.`
      }`}
    >
      <Segmented
        label="Thinking effort"
        size="sm"
        value={effort ?? ''}
        onValueChange={(id) => {
          const level = levels.find((candidate) => candidate.effort === id)
          if (!level) return
          onChange({
            thinking: level.thinking,
            ...(level.budget === null ? {} : { reasoningBudget: level.budget })
          })
        }}
        options={levels.map((level) => ({ id: level.effort, label: level.label }))}
      />
    </Row>
  )
}
