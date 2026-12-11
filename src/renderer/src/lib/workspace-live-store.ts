// Live files-and-terminal state per chat stream: the questions waiting for the person and the
// commands printing right now. One subscription for the whole window, so a message row that
// re-mounts (scrolling, switching chats) finds its cards and output where they were.

import { useSyncExternalStore } from 'react'
import type {
  WorkspaceAsk,
  WorkspaceChoice,
  WorkspaceLive
} from '../../../shared/workspace-contract'

export interface LiveAsk {
  ask: WorkspaceAsk
  /** Set once answered; the card then shows the choice and fades. */
  answered?: WorkspaceChoice
  answeredAt?: number
}

export interface LiveRun {
  runId: string
  command: string
  shown: string
  sandboxed: boolean
  output: string
  ended: boolean
  exitCode: number | null
  stopped: boolean
}

export interface StreamWorkspace {
  asks: LiveAsk[]
  runs: LiveRun[]
}

const EMPTY: StreamWorkspace = { asks: [], runs: [] }
const MAX_OUTPUT = 200_000
const state = new Map<string, StreamWorkspace>()
const listeners = new Set<() => void>()
let subscribed = false

function emit(): void {
  for (const l of listeners) l()
}

function apply(streamId: string, event: WorkspaceLive): void {
  const prev = state.get(streamId) ?? EMPTY
  let next: StreamWorkspace = prev
  if (event.kind === 'ask') {
    next = { ...prev, asks: [...prev.asks, { ask: event.ask }] }
  } else if (event.kind === 'answered') {
    next = {
      ...prev,
      asks: prev.asks.map((a) =>
        a.ask.id === event.id && !a.answered
          ? { ...a, answered: event.choice, answeredAt: Date.now() }
          : a
      )
    }
  } else if (event.kind === 'run_started') {
    next = {
      ...prev,
      runs: [
        ...prev.runs,
        {
          runId: event.runId,
          command: event.command,
          shown: event.shown,
          sandboxed: event.sandboxed,
          output: '',
          ended: false,
          exitCode: null,
          stopped: false
        }
      ]
    }
  } else if (event.kind === 'run_output') {
    next = {
      ...prev,
      runs: prev.runs.map((r) =>
        r.runId === event.runId ? { ...r, output: (r.output + event.chunk).slice(-MAX_OUTPUT) } : r
      )
    }
  } else {
    next = {
      ...prev,
      runs: prev.runs.map((r) =>
        r.runId === event.runId
          ? { ...r, ended: true, exitCode: event.exitCode, stopped: event.stopped }
          : r
      )
    }
  }
  state.set(streamId, next)
  emit()
}

function ensureSubscribed(): void {
  // At import the bridge may not be there yet (tests install it later); the first hook subscribes then.
  if (subscribed || typeof window === 'undefined') return
  const api = (window as { api?: Partial<Window['api']> }).api
  if (!api?.onRagStream) return
  subscribed = true
  api.onRagStream((data) => {
    if (data.type === 'workspace' && data.workspace) apply(data.streamId, data.workspace)
  })
}

/** A stream's live cards and runs. */
export function useStreamWorkspace(streamId: string): StreamWorkspace {
  ensureSubscribed()
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => state.get(streamId) ?? EMPTY
  )
}

/** Mark a card answered at once, before main confirms: pressed answers within a frame. */
export function markAnswered(streamId: string, id: string, choice: WorkspaceChoice): void {
  apply(streamId, { kind: 'answered', id, choice })
}

ensureSubscribed()
