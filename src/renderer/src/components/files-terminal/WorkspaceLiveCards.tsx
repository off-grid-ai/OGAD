// The inline files-and-terminal cards of a reply that is still being written: the approval card
// (a command, a diff, a file operation, or a folder to share) and the live terminal of a running
// command with Stop. The approval card is the one loud thing on screen; Enter says yes, Escape no.

import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  FolderSimple,
  FolderSimplePlus,
  PencilSimple,
  PlugsConnected,
  Stop,
  Terminal,
  Warning
} from '@phosphor-icons/react'
import { Button } from '../ui/button'
import {
  markAnswered,
  useStreamWorkspace,
  type LiveAsk,
  type LiveRun
} from '../../lib/workspace-live-store'
import type {
  WorkspaceAnswer,
  WorkspaceAsk,
  WorkspaceChoice
} from '../../../../shared/workspace-contract'
import { DiffBlock } from './WorkspaceToolDetail'

const ANSWER_LINGER_MS = 1400

const CHOICE_DONE: Record<WorkspaceChoice, string> = {
  run: 'Allowed',
  always: 'Always allowed',
  chat: 'Allowed for this chat',
  deny: 'Declined'
}

function answer(streamId: string, ask: WorkspaceAsk, reply: WorkspaceAnswer): void {
  markAnswered(streamId, ask.id, reply.choice)
  void window.api.workspace?.answer(ask.id, reply)
}

function AskCard({
  streamId,
  live
}: Readonly<{ streamId: string; live: LiveAsk }>): React.JSX.Element {
  const { ask, answered } = live
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(ask.kind === 'command' ? ask.command : '')
  const primary = useRef<HTMLButtonElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const pending = !answered
  // An emptied command can't be run, and an edited one can't be saved as the rule offered for the
  // command as asked: Always allow shows only for the command unchanged.
  const emptyCommand = ask.kind === 'command' && !draft.trim()
  const editedCommand = ask.kind === 'command' && draft.trim() !== ask.command

  // Focus the answer only when nothing is being typed: a card arriving mid-sentence must never
  // turn the next Enter in the chat box into an approval.
  useEffect(() => {
    if (!pending || editing) return
    const active = document.activeElement
    const typing =
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement ||
      (active instanceof HTMLElement && active.isContentEditable)
    if (!typing) primary.current?.focus({ preventScroll: true })
  }, [pending, editing])

  const yes = (): void => {
    if (emptyCommand) return
    answer(
      streamId,
      ask,
      ask.kind === 'folder'
        ? { choice: 'chat' }
        : {
            choice: 'run',
            ...(ask.kind === 'command' && draft.trim() !== ask.command
              ? { command: draft.trim() }
              : {})
          }
    )
  }
  const no = (): void => answer(streamId, ask, { choice: 'deny' })

  // Escape anywhere inside the card says no. Listened for on the card itself, which holds the
  // buttons and the editor that the key comes from.
  const onEscape = useRef<() => void>(() => {})
  useEffect(() => {
    onEscape.current = () => {
      if (pending) no()
    }
  })
  useEffect(() => {
    const element = card.current
    if (!element) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onEscape.current()
    }
    element.addEventListener('keydown', onKeyDown)
    return () => element.removeEventListener('keydown', onKeyDown)
  }, [])

  // Editing the command puts the cursor in it, and keeps the grown card's Run and Don't buttons in
  // view rather than under the message box.
  useEffect(() => {
    if (!editing) return
    editor.current?.focus({ preventScroll: true })
    card.current?.scrollIntoView?.({ block: 'nearest' })
  }, [editing])

  const icon =
    ask.kind === 'command' ? (
      <Terminal className="size-4 shrink-0 text-primary" />
    ) : ask.kind === 'write' ? (
      <PencilSimple className="size-4 shrink-0 text-primary" />
    ) : ask.kind === 'folder' ? (
      <FolderSimplePlus className="size-4 shrink-0 text-primary" />
    ) : ask.kind === 'setup' ? (
      <PlugsConnected className="size-4 shrink-0 text-primary" />
    ) : (
      <FolderSimple className="size-4 shrink-0 text-primary" />
    )

  const title =
    ask.kind === 'command' ? (
      <>
        Run a command in <code className="font-mono text-xs">{ask.shown}</code>
      </>
    ) : ask.kind === 'write' ? (
      <>
        {ask.created ? 'Create' : 'Edit'} <code className="font-mono text-xs">{ask.shown}</code>{' '}
        <span className="font-mono text-xs text-muted-foreground">
          +{ask.added} −{ask.removed}
        </span>
      </>
    ) : ask.kind === 'folder' ? (
      <>
        Let Off Grid AI look in <code className="font-mono text-xs">{ask.shown}</code>?
      </>
    ) : (
      ask.title
    )

  return (
    <div
      ref={card}
      role="group"
      aria-label="Waiting for your answer"
      className={`w-full max-w-[85%] overflow-hidden rounded-xl border bg-card/80 backdrop-blur transition-[border-color,box-shadow,opacity] duration-150 ${
        pending
          ? 'border-primary/50 shadow-[0_0_0_4px_color-mix(in_srgb,var(--primary)_12%,transparent)]'
          : 'border-border opacity-70'
      }`}
    >
      <div className="flex items-start gap-2 px-3 pt-2.5 text-sm">
        <span className="mt-0.5">{icon}</span>
        <span className="min-w-0 flex-1 leading-snug">{title}</span>
      </div>
      {ask.kind === 'command' ? (
        <div className="px-3 pt-2">
          {editing ? (
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  yes()
                }
              }}
              ref={editor}
              rows={Math.min(6, draft.split('\n').length + 1)}
              aria-label="Command"
              // The app's mono face set on the field itself: a form control does not take it from
              // the utility class alone in every theme.
              style={{ fontFamily: 'var(--og-font-mono)' }}
              className="w-full resize-none rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          ) : (
            <pre className="whitespace-pre-wrap break-all rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-xs">
              {draft}
            </pre>
          )}
        </div>
      ) : null}
      {ask.kind === 'write' ? (
        <div className="mx-3 mt-2 max-h-64 overflow-auto rounded-lg border border-border">
          <DiffBlock diff={ask.diff} />
        </div>
      ) : null}
      {ask.kind === 'setup' ? (
        <ul className="mx-3 mt-2 space-y-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs">
          {ask.items.map((item) => (
            <li key={item} className="break-words">
              {item}
            </li>
          ))}
        </ul>
      ) : null}
      {ask.kind === 'manage' && ask.items.length > 1 ? (
        <ul className="mx-3 mt-2 max-h-28 overflow-auto rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
          {ask.items.slice(0, 40).map((item) => (
            <li key={item} className="truncate">
              {item}
            </li>
          ))}
          {ask.items.length > 40 ? <li>… {ask.items.length - 40} more</li> : null}
        </ul>
      ) : null}
      <div className="space-y-0.5 px-3 pt-2 text-xs text-muted-foreground">
        {ask.kind === 'command' && ask.description ? <p>{ask.description}</p> : null}
        {ask.kind === 'command'
          ? ask.reasons.map((reason) => (
              <p key={reason} className="flex items-center gap-1.5">
                <Warning className="size-3.5 shrink-0" /> {reason}
              </p>
            ))
          : null}
        {ask.kind === 'manage' ? <p>{ask.reassurance}</p> : null}
        {ask.kind === 'setup' ? <p>{ask.undo}</p> : null}
        {ask.kind === 'folder' ? <p>It can list and open files there. Changes still ask.</p> : null}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border px-3 py-2">
        {pending ? (
          <>
            <Button
              ref={primary}
              size="sm"
              onClick={yes}
              disabled={emptyCommand}
              className="shadow-[0_0_18px_color-mix(in_srgb,var(--primary)_25%,transparent)]"
            >
              {ask.kind === 'folder'
                ? 'For this chat'
                : ask.kind === 'command'
                  ? 'Run once'
                  : ask.kind === 'write'
                    ? ask.created
                      ? 'Create'
                      : 'Save'
                    : ask.kind === 'setup'
                      ? 'Set it up'
                      : 'Allow'}
              <kbd className="ml-1 font-mono text-[10px] opacity-60">↵</kbd>
            </Button>
            {ask.kind === 'folder' ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => answer(streamId, ask, { choice: 'always' })}
              >
                Always
              </Button>
            ) : null}
            {ask.kind === 'command' && ask.offerRule && !editedCommand ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => answer(streamId, ask, { choice: 'always' })}
              >
                Always allow <code className="ml-1 font-mono text-xs">{ask.offerRule}</code>
              </Button>
            ) : null}
            {ask.kind === 'write' ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => answer(streamId, ask, { choice: 'always' })}
              >
                Always allow edits here
              </Button>
            ) : null}
            {ask.kind === 'manage' && ask.offerAlways ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => answer(streamId, ask, { choice: 'always' })}
              >
                {ask.offerAlways.label}
              </Button>
            ) : null}
            {ask.kind === 'command' && !editing ? (
              <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                Edit
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto text-muted-foreground"
              onClick={no}
            >
              {ask.kind === 'folder' ? 'No' : ask.kind === 'setup' ? 'Not now' : "Don't"}
              <kbd className="ml-1 font-mono text-[10px] opacity-60">esc</kbd>
            </Button>
          </>
        ) : (
          <span className="text-xs text-muted-foreground" role="status">
            {CHOICE_DONE[answered]}
          </span>
        )}
      </div>
    </div>
  )
}

function RunCard({ run }: Readonly<{ run: LiveRun }>): React.JSX.Element {
  const [stopping, setStopping] = useState(false)
  const box = useRef<HTMLPreElement>(null)
  useEffect(() => {
    const el = box.current
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 40) el.scrollTop = el.scrollHeight
  }, [run.output])
  const status = run.ended
    ? run.stopped
      ? 'Stopped'
      : run.exitCode === 0
        ? 'Done'
        : `Exit ${run.exitCode ?? '?'}`
    : stopping
      ? 'Stopping…'
      : 'Running'
  return (
    <div
      className="w-full max-w-[85%] overflow-hidden rounded-xl border border-border bg-card/80"
      aria-live="polite"
    >
      <div className="flex items-center gap-2 px-3 py-2 text-sm">
        <span className="font-mono text-primary">$</span>
        <code className="min-w-0 flex-1 truncate font-mono text-xs">{run.command}</code>
        <span className="font-mono text-[11px] text-muted-foreground">
          {run.shown}
          {run.sandboxed ? '' : ' · no sandbox'}
        </span>
        <span
          className={`font-mono text-[11px] ${run.ended ? 'text-muted-foreground' : 'text-primary'}`}
        >
          {status}
        </span>
        {!run.ended ? (
          <Button
            size="icon-xs"
            variant="outline"
            aria-label="Stop the command"
            title="Stop"
            disabled={stopping}
            onClick={() => {
              setStopping(true)
              void window.api.workspace?.stopRun(run.runId)
            }}
          >
            <Stop weight="fill" className="size-3" />
          </Button>
        ) : null}
      </div>
      <pre
        ref={box}
        className="max-h-56 overflow-auto whitespace-pre-wrap break-all border-t border-border bg-background px-3 py-2 font-mono text-xs text-muted-foreground"
      >
        {run.output || (run.ended ? '(no output)' : 'Waiting for output…')}
      </pre>
    </div>
  )
}

/** The live cards of one streaming reply. Renders nothing when there are none. */
export function WorkspaceLiveCards({
  streamId
}: Readonly<{ streamId: string }>): React.JSX.Element | null {
  const { asks, runs } = useStreamWorkspace(streamId)
  const reduceMotion = useReducedMotion()
  // Answered cards stay a moment so the choice registers, then give way to the result row.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set())
  const answeredIds = asks.flatMap((a) => (a.answered && !gone.has(a.ask.id) ? [a.ask.id] : []))
  const answeredKey = answeredIds.join(',')
  useEffect(() => {
    if (!answeredKey) return
    const ids = answeredKey.split(',')
    const timer = setTimeout(() => setGone((prev) => new Set([...prev, ...ids])), ANSWER_LINGER_MS)
    return () => clearTimeout(timer)
  }, [answeredKey])
  const visibleAsks = asks.filter((a) => !gone.has(a.ask.id))
  const liveRuns = runs.filter((r) => !r.ended)
  if (!visibleAsks.length && !liveRuns.length) return null
  return (
    <div className="flex w-full flex-col gap-2">
      <AnimatePresence initial={false}>
        {visibleAsks.map((live) => (
          <motion.div
            key={live.ask.id}
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.99 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
          >
            <AskCard streamId={streamId} live={live} />
          </motion.div>
        ))}
        {liveRuns.map((run) => (
          <motion.div
            key={run.runId}
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
          >
            <RunCard run={run} />
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}
