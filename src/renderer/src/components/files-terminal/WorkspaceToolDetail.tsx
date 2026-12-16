// A finished files-and-terminal step, opened in the chat's work timeline: a command's output as
// a terminal, a file change as a diff, a listing as monospace rows, and Undo when the change can
// be undone. Everything is read from the tool's saved result text, so it survives a reload.

import { useState } from 'react'
import { ArrowCounterClockwise, Check } from '@phosphor-icons/react'
import { Button } from '../ui/button'
import { WORKSPACE_RESULT_MARK } from '../../../../shared/workspace-contract'

/** `+  12 text` / `-  12 text` / `   12 text` lines from formatDiff, coloured by kind. */
export function DiffBlock({ diff }: Readonly<{ diff: string }>): React.JSX.Element {
  return (
    <div className="overflow-x-auto bg-background py-1 font-mono text-xs leading-relaxed">
      {diff.split('\n').map((line, i) => {
        const mark = line[0]
        const cls =
          mark === '+'
            ? 'bg-primary/10 text-foreground'
            : mark === '-'
              ? 'bg-destructive/10 text-muted-foreground line-through decoration-destructive/40'
              : 'text-muted-foreground'
        return (
          <div key={i} className={`whitespace-pre px-3 ${cls}`}>
            {line || ' '}
          </div>
        )
      })}
    </div>
  )
}

function UndoButton({ changeId }: Readonly<{ changeId: string }>): React.JSX.Element {
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'failed'>('idle')
  const [detail, setDetail] = useState('')
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        size="xs"
        variant="outline"
        disabled={state === 'working' || state === 'done'}
        aria-label="Undo this change"
        onClick={async () => {
          setState('working')
          const result = await window.api.workspace?.undo(changeId)
          setState(result?.ok ? 'done' : 'failed')
          setDetail(result?.ok ? '' : (result?.detail ?? 'It could not be undone.'))
        }}
      >
        {state === 'done' ? (
          <Check className="size-3" />
        ) : (
          <ArrowCounterClockwise className="size-3" />
        )}
        {state === 'done' ? 'Undone' : state === 'working' ? 'Undoing…' : 'Undo'}
      </Button>
      {state === 'failed' ? <span className="text-xs text-destructive">{detail}</span> : null}
    </span>
  )
}

/** The status lines our results start with, split from the body. */
function parse(result: string): { head: string[]; body: string; changeId: string | null } {
  const changeId = WORKSPACE_RESULT_MARK.change.exec(result)?.[1] ?? null
  const lines = result.split('\n')
  const head: string[] = []
  let i = 0
  while (i < lines.length && /^(\$ |Folder: |Exit: |Change: )/.test(lines[i]!)) {
    if (!lines[i]!.startsWith('Change: ')) head.push(lines[i]!)
    i++
  }
  return { head, body: lines.slice(i).join('\n'), changeId }
}

export function WorkspaceToolDetail({
  name,
  result
}: Readonly<{ name: string; result: string }>): React.JSX.Element {
  if (name === 'run_command') {
    const { head, body, changeId } = parse(result)
    return (
      <div className="space-y-2">
        <div className="overflow-hidden rounded-lg border border-border">
          <div className="border-b border-border px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
            {head.join(' · ')}
          </div>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all bg-background px-3 py-2 font-mono text-xs text-muted-foreground">
            {body}
          </pre>
        </div>
        {changeId ? <UndoButton changeId={changeId} /> : null}
      </div>
    )
  }
  if (name === 'write_file' || name === 'manage_files') {
    const lines = result.split('\n')
    const title = lines[0] ?? ''
    const changeId = WORKSPACE_RESULT_MARK.change.exec(result)?.[1] ?? null
    const rest = lines
      .slice(1)
      .filter((l) => !WORKSPACE_RESULT_MARK.change.test(l))
      .join('\n')
    return (
      <div className="space-y-2">
        <p className="text-sm">{title}</p>
        {rest ? (
          <div className="max-h-72 overflow-auto rounded-lg border border-border">
            {name === 'write_file' ? (
              <DiffBlock diff={rest} />
            ) : (
              <pre className="bg-background px-3 py-2 font-mono text-xs text-muted-foreground">
                {rest}
              </pre>
            )}
          </div>
        ) : null}
        {changeId ? <UndoButton changeId={changeId} /> : null}
      </div>
    )
  }
  return (
    <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs text-muted-foreground">
      {result}
    </pre>
  )
}
