// The inline question: the tool asks, the chat that is streaming shows the card, the person's
// click comes back over IPC and the tool carries on. Stopping the turn answers "no".

import type { WorkspaceAnswer, WorkspaceAsk, WorkspaceLive } from '../../shared/workspace-contract'

const pending = new Map<string, (answer: WorkspaceAnswer) => void>()

/** Build the askUser function for one streaming chat turn. */
export function makeAskUser(
  send: (event: WorkspaceLive) => void,
  signal: AbortSignal
): (ask: WorkspaceAsk) => Promise<WorkspaceAnswer> {
  return (ask) =>
    new Promise<WorkspaceAnswer>((resolve) => {
      if (signal.aborted) return resolve({ choice: 'deny' })
      const done = (answer: WorkspaceAnswer): void => {
        pending.delete(ask.id)
        signal.removeEventListener('abort', onAbort)
        send({ kind: 'answered', id: ask.id, choice: answer.choice })
        resolve(answer)
      }
      const onAbort = (): void => done({ choice: 'deny' })
      signal.addEventListener('abort', onAbort, { once: true })
      pending.set(ask.id, done)
      send({ kind: 'ask', ask })
    })
}

/** The person answered a card. False when no question with that id is waiting. */
export function answerAsk(id: string, answer: WorkspaceAnswer): boolean {
  const resolve = pending.get(id)
  if (!resolve) return false
  resolve(answer)
  return true
}

export function parseAnswer(value: unknown): WorkspaceAnswer | null {
  if (!value || typeof value !== 'object') return null
  const v = value as { choice?: unknown; command?: unknown }
  if (v.choice !== 'run' && v.choice !== 'always' && v.choice !== 'chat' && v.choice !== 'deny')
    return null
  // An emptied command approves nothing: never fall back to the one the user cleared.
  if (typeof v.command === 'string' && !v.command.trim()) return { choice: 'deny' }
  return {
    choice: v.choice,
    ...(typeof v.command === 'string' && v.command.trim() ? { command: v.command } : {})
  }
}
