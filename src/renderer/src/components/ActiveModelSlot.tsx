// One model slot, drawn the same way everywhere a model is picked for a job: Text & Vision, Image,
// Voice, Transcription, and each Task role (grounding specialist, decision model). The active model
// is shown in one searchable dropdown that also switches it; its state sits on the heading line, with
// Unload, which frees it from memory (it reloads on next use). A slot that follows another choice
// shows a read-only card instead. Callers own the data and the actions; this only draws and asks.

import type { ReactNode } from 'react'
import { CircleNotch, Cloud, DownloadSimple, Power } from '@phosphor-icons/react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { Badge } from '@offgrid/operator-ui/operator/coss/badge'
import { Card } from '@offgrid/operator-ui/operator/coss/card'
import { Section } from '@offgrid/operator-ui/operator/experience'
import { Button } from './ui/button'
import { GlyphSwap, IconTip } from './IconTip'
import { SettingsSelect, type SettingsSelectOption } from './SettingsSelect'

/** Per-slot unload state. Absent = loaded or idle. */
export type UnloadStatus = 'unloading' | 'unloaded' | 'error'

const EASE = [0.16, 1, 0.3, 1] as const

export function UnloadButton(props: {
  readonly status?: UnloadStatus
  readonly onUnload: () => void
}): React.JSX.Element {
  const { status } = props
  return (
    <IconTip
      label={
        <>
          {status === 'error' ? 'Restart to unload' : 'Unload'}
          <span className="block text-muted-foreground">
            {status === 'error'
              ? 'Unload unavailable — restart the app'
              : status === 'unloaded'
                ? 'Already unloaded — reloads on next use'
                : 'Unload from memory now — frees RAM; reloads on next use'}
          </span>
        </>
      }
    >
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={status === 'error' ? 'Restart to unload' : 'Unload'}
        aria-busy={status === 'unloading' || undefined}
        onClick={props.onUnload}
        disabled={status === 'unloading' || status === 'unloaded'}
        className={status === 'error' ? 'text-amber-400' : 'text-neutral-500 hover:text-red-400'}
      >
        <GlyphSwap glyphKey={status === 'unloading' ? 'busy' : 'idle'}>
          {status === 'unloading' ? (
            <CircleNotch className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Power className="h-3.5 w-3.5" />
          )}
        </GlyphSwap>
      </Button>
    </IconTip>
  )
}

export function ActiveModelSlot(props: {
  /** Names the slot's region for assistive technology and tests. */
  readonly ariaLabel: string
  readonly label: ReactNode
  /** What the slot's model does (Task roles). */
  readonly does?: ReactNode
  /** The active model, or null when nothing is picked yet. */
  readonly active: {
    readonly name: string
    readonly detail?: ReactNode
    readonly remote?: boolean
    /** Capability icons for the chosen model, shown the same way the dropdown rows show them. */
    readonly capabilities?: ReactNode
    /**
     * The one step this card still owes — today, fetching a model the slot points at but has not
     * downloaded. Given, the whole card becomes the button for it (no state shown without its action).
     */
    readonly next?: {
      readonly label: string
      readonly onAct: () => void
      readonly pending?: boolean
      /** 0–100 while the step runs; drives the hairline under the card. */
      readonly percent?: number
    }
  } | null
  /** Shown instead of the card and dropdown when no model of this kind is on the device. */
  readonly empty?: ReactNode
  readonly busy?: boolean
  /** Omitted: nothing here can be unloaded (a remote model, or a role that uses another slot). */
  readonly unload?: { readonly status?: UnloadStatus; readonly onUnload: () => void }
  /** Omitted: the slot follows another choice and cannot be switched here. */
  readonly select?: {
    readonly id: string
    readonly label: string
    readonly value: string
    readonly options: readonly SettingsSelectOption<string>[]
    readonly disabled?: boolean
    readonly onValueChange: (value: string) => void
  }
  /** Section actions besides Unload (for example a task's strategy). */
  readonly actions?: ReactNode
}): React.JSX.Element {
  const reduceMotion = useReducedMotion()
  const markMotion = reduceMotion
    ? { initial: false as const, transition: { duration: 0 } }
    : {
        initial: { opacity: 0, scale: 0.5 },
        animate: { opacity: 1, scale: 1 },
        exit: { opacity: 0, scale: 0.5 },
        transition: { type: 'spring' as const, stiffness: 500, damping: 28 }
      }
  const { active, unload, select } = props
  const unloaded = unload?.status === 'unloaded'
  const next = active?.next
  const actionable = !!next && !next.pending

  // What the chosen model is doing, beside its name. With a dropdown this sits on the slot's heading
  // line, so the slot stays one control; without one it sits inside the card.
  const status = (
    <AnimatePresence mode="popLayout" initial={false}>
      {props.busy ? (
        <motion.span key="busy" className="flex" {...markMotion}>
          <CircleNotch className="h-3.5 w-3.5 animate-spin text-neutral-500" />
        </motion.span>
      ) : next ? (
        <motion.span key="next" className="flex text-amber-400" {...markMotion}>
          {next.pending ? (
            <CircleNotch className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <DownloadSimple className="h-3.5 w-3.5" />
          )}
        </motion.span>
      ) : active && unloaded ? (
        <motion.span key="unloaded" className="flex" {...markMotion}>
          <Badge variant="outline" size="sm">
            <Power className="h-3 w-3" /> Unloaded
          </Badge>
        </motion.span>
      ) : null}
    </AnimatePresence>
  )
  const remoteMark = active?.remote ? (
    <span
      role="img"
      title="Remote"
      aria-label="Remote"
      className="flex shrink-0 text-green-500 [&>svg]:h-3.5 [&>svg]:w-3.5"
    >
      <Cloud />
    </span>
  ) : null
  const progress =
    next?.pending && typeof next.percent === 'number' ? (
      <motion.span
        className="absolute inset-x-0 bottom-0 h-0.5 bg-amber-500/80"
        initial={false}
        animate={{ width: `${Math.max(2, Math.min(100, next.percent))}%` }}
        transition={{ duration: 0.3, ease: EASE }}
      />
    ) : null

  // A step the model still owes (a download) stays one click away on the heading line.
  const nextAction = next ? (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      aria-label={next.label}
      disabled={!actionable}
      onClick={next.onAct}
      title={next.label}
      // It gives way like the detail beside it: a model's long name never widens the panel.
      className="relative h-6 min-w-0 shrink gap-1 overflow-hidden px-2 text-amber-400 hover:text-amber-300"
    >
      {status}
      <span className="min-w-0 truncate">{next.label}</span>
      {progress}
    </Button>
  ) : null

  const headingActions =
    props.actions || (active && (unload || select)) ? (
      // The heading shares one line with the label: long detail (a GPU's full name) takes the room
      // the label leaves and truncates there, its full text on hover.
      <span className="flex min-w-0 items-center justify-end gap-2 text-xs text-neutral-500">
        {props.actions}
        {select && active ? (
          <>
            {remoteMark}
            {active.capabilities}
            {active.detail ? (
              <span
                className="min-w-0 truncate"
                title={typeof active.detail === 'string' ? active.detail : undefined}
              >
                {active.detail}
              </span>
            ) : null}
            {nextAction ?? status}
          </>
        ) : null}
        {active && unload ? (
          <UnloadButton status={unload.status} onUnload={unload.onUnload} />
        ) : null}
      </span>
    ) : null

  return (
    <section aria-label={props.ariaLabel}>
      {/* Section's heading keeps its actions whole and lets the label shrink, so a long status
          would squeeze the label into a column. Here the label keeps its width and the actions
          shrink instead, so the detail inside them truncates. */}
      <Section
        className="[&>div:first-child]:gap-3 [&>div:first-child>div:first-child]:shrink-0 [&>div:first-child>div:last-child]:min-w-0 [&>div:first-child>div:last-child]:shrink"
        label={<span className="whitespace-nowrap">{props.label}</span>}
        actions={headingActions}
      >
        {props.does ? (
          <p className="mb-2 text-xs leading-snug text-neutral-500">{props.does}</p>
        ) : null}
        {props.empty && !active && (select?.options.length ?? 0) === 0 ? (
          <p className="text-xs text-neutral-500">{props.empty}</p>
        ) : select ? (
          // One control: the dropdown shows the chosen model and lists every model, the chosen one
          // ticked. Typing searches. With nothing else to pick it stays, saying so.
          <SettingsSelect<string>
            id={select.id}
            label={select.label}
            value={select.value}
            placeholder={select.options.length === 0 ? 'No model on this device' : 'Choose a model'}
            searchable
            disabled={select.options.length === 0 || select.disabled || props.busy}
            onValueChange={(value) => {
              if (value !== select.value) select.onValueChange(value)
            }}
            options={select.options}
          />
        ) : (
          <motion.div layout={!reduceMotion} transition={{ duration: 0.4, ease: EASE }}>
            <Card
              aria-label={next ? next.label : `${props.ariaLabel} active model`}
              role={actionable ? 'button' : undefined}
              tabIndex={actionable ? 0 : undefined}
              onClick={actionable ? next.onAct : undefined}
              onKeyDown={
                actionable
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        next.onAct()
                      }
                    }
                  : undefined
              }
              className={`relative flex w-full min-w-0 flex-row items-center justify-between gap-3 overflow-hidden rounded-md border px-3 py-2 text-xs transition-colors duration-200 ${
                next
                  ? 'cursor-pointer border-amber-500/30 hover:bg-amber-500/5'
                  : active && !unloaded
                    ? 'border-green-500/25 bg-green-500/5'
                    : 'border-neutral-800'
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="block truncate text-sm text-neutral-100">
                  {active ? active.name : 'None selected'}
                </span>
                {remoteMark}
              </span>
              {/* A long detail (an endpoint URL) truncates, full text on hover; the model name
                  keeps its room. */}
              <span className="flex min-w-0 items-center gap-2 text-xs text-neutral-500">
                {active?.capabilities}
                {active?.detail ? (
                  <span
                    className="min-w-0 truncate"
                    title={typeof active.detail === 'string' ? active.detail : undefined}
                  >
                    {active.detail}
                  </span>
                ) : null}
                {status}
              </span>
              {progress}
            </Card>
          </motion.div>
        )}
      </Section>
    </section>
  )
}
