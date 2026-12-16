// What passes between the main process and the chat for files and terminal: the question the
// assistant asks inline, the person's answer, and a running command's live output.

export type WorkspaceAsk =
  | {
      kind: 'folder'
      id: string
      /** Absolute folder, and as the person reads it (~/Movies). */
      folder: string
      shown: string
    }
  | {
      kind: 'command'
      id: string
      command: string
      /** The folder it runs in, as shown. */
      shown: string
      /** One plain line on what it does, when that is certain. */
      description: string | null
      reasons: string[]
      /** The prefix "Always allow" saves; null when none may be offered. */
      offerRule: string | null
      network: boolean
    }
  | {
      kind: 'write'
      id: string
      shown: string
      created: boolean
      diff: string
      added: number
      removed: number
    }
  | {
      kind: 'manage'
      id: string
      operation: 'copy' | 'move' | 'rename' | 'mkdir' | 'trash'
      /** "Copy 14 files into ~/Documents/Taxes/2026" */
      title: string
      /** What will not happen ("The originals stay where they are"). */
      reassurance: string
      items: string[]
      /** "Always allow copies into Documents", when a folder rule may be offered. */
      offerAlways: { label: string; folder: string } | null
    }
  | {
      kind: 'setup'
      id: string
      /** "Add the GitHub connector" */
      title: string
      /** One line per thing that changes. */
      items: string[]
      /** Where to undo it ("You can remove it in Settings › Connectors."). */
      undo: string
    }

export type WorkspaceChoice = 'run' | 'always' | 'chat' | 'deny'

export interface WorkspaceAnswer {
  choice: WorkspaceChoice
  /** The command as the person edited it on the card. */
  command?: string
}

export type WorkspaceLive =
  | { kind: 'ask'; ask: WorkspaceAsk }
  | { kind: 'answered'; id: string; choice: WorkspaceChoice }
  | { kind: 'run_started'; runId: string; command: string; shown: string; sandboxed: boolean }
  | { kind: 'run_output'; runId: string; chunk: string }
  | { kind: 'run_ended'; runId: string; exitCode: number | null; stopped: boolean }

/** The status line a workspace tool result starts with, read back by the chat row. */
export const WORKSPACE_RESULT_MARK = {
  /** `Change: <id>` on its own line: this result can be undone. */
  change: /^Change: ([a-f0-9-]{36})$/m,
  /** `Exit: <code>` on a command result. */
  exit: /^Exit: (-?\d+|stopped|needs input)$/m
}
