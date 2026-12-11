// The workspace rail of the action engine: runs an approved file change or starts an approved
// command. The engine keeps the durable record, the routine approval queue and the audit trail;
// this module only does the work and names what to undo.
//
// A command finishes in the engine as soon as it has started (like a Web Use task), so a long
// build never holds the engine's single queue; the chat follows the live run by its id.

import type { ActionRecord, ExecuteResult, HandlerRegistry } from '@offgrid/use'
import type { ManageOperation } from '@offgrid/workspace'
import { ChangeRecorder, undoChange } from './changes'
import { runManage, runWrite, type ManagePlan } from './fs-ops'
import { startRun } from './runner'

export const FILE_ACTION = 'file' as const
export const COMMAND_ACTION = 'command' as const

export type FileActionArgs =
  // `expected`: the file's fingerprint when approved (null: it did not exist). Older queued
  // records have none and write as before.
  | { op: 'write'; file: string; after: string; created: boolean; expected?: string | null }
  | { op: ManageOperation; items: ManagePlan['items']; destination?: string }

export interface CommandActionArgs {
  command: string
  cwd: string
  folders: string[]
  network: boolean
  sandbox: boolean
  launchKey?: string
}

/** `run:<id>` in the attempt detail carries the live run to the chat that follows it. */
export function runIdFromRecord(record: ActionRecord): string | null {
  const detail = record.attemptLog.at(-1)?.detail ?? ''
  return /run:([a-f0-9-]{36})/.exec(detail)?.[1] ?? null
}

async function executeFile(args: FileActionArgs): Promise<ExecuteResult> {
  const recorder = new ChangeRecorder()
  try {
    if (args.op === 'write') {
      await runWrite(
        { file: args.file, before: '', after: args.after, created: args.created },
        recorder,
        args.expected
      )
    } else {
      await runManage({ operation: args.op, items: args.items }, args.destination, recorder)
    }
  } catch (error) {
    // Some items may already be done (the first of three moves): put them back, so a failed
    // change leaves the files as they were.
    const kept = await recorder.rollback()
    const detail = (error as Error).message
    return kept
      ? {
          ok: false,
          detail: `${detail} Some items could not be put back; Undo can finish it.\nChange: ${kept}`,
          effectId: kept
        }
      : { ok: false, detail: `${detail} Anything already done was put back.` }
  }
  if (!recorder.undoable) return { ok: true, detail: 'done' }
  return { ok: true, detail: 'done', effectId: await recorder.commit() }
}

async function executeCommand(args: CommandActionArgs): Promise<ExecuteResult> {
  const { runId } = await startRun(args.command, {
    cwd: args.cwd,
    folders: args.folders,
    network: args.network,
    sandbox: args.sandbox,
    ...(args.launchKey ? { launchKey: args.launchKey } : {})
  })
  return { ok: true, detail: `run:${runId}` }
}

export async function executeWorkspaceAction(action: ActionRecord): Promise<ExecuteResult> {
  try {
    if (action.type === FILE_ACTION)
      return await executeFile(action.args as unknown as FileActionArgs)
    if (action.type === COMMAND_ACTION)
      return await executeCommand(action.args as unknown as CommandActionArgs)
    return { ok: false, detail: `the workspace rail does not run '${action.type}'` }
  } catch (error) {
    return { ok: false, detail: (error as Error).message }
  }
}

const undo = async (action: ActionRecord): Promise<{ ok: boolean; detail?: string }> =>
  action.effectId ? undoChange(action.effectId) : { ok: false, detail: 'nothing to undo' }

export function registerWorkspaceRail(registry: HandlerRegistry): void {
  registry.register({
    type: FILE_ACTION,
    rail: 'workspace',
    defaultRisk: 'mutate',
    verification: 'none_fuzzy',
    attemptTimeoutMs: 10 * 60 * 1000,
    undo
  })
  registry.register({
    type: COMMAND_ACTION,
    rail: 'workspace',
    defaultRisk: 'mutate',
    verification: 'none_fuzzy',
    // Only the start happens inside the engine; the run is followed outside it. No undo:
    // rolling a folder back would also throw away work done since.
    attemptTimeoutMs: 5 * 60 * 1000
  })
}
