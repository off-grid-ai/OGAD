// Reading the saved result text of a files-and-terminal step (see src/main/tools/
// workspaceToolExtension.ts for how it is written): which tools are ours and a row's summary line.

import { WORKSPACE_TOOL_NAMES } from '@offgrid/workspace'
import { WORKSPACE_RESULT_MARK } from '../../../shared/workspace-contract'

export const WORKSPACE_TOOLS: ReadonlySet<string> = new Set(WORKSPACE_TOOL_NAMES)

/** The one-line summary on a collapsed row. */
export function workspaceRowSummary(name: string, result: string, failed: boolean): string {
  const first = result.split('\n').find((l) => l.trim()) ?? ''
  if (name === 'run_command') {
    const exit = WORKSPACE_RESULT_MARK.exit.exec(result)?.[1]
    const command = first.startsWith('$ ') ? first.slice(2) : first
    if (!exit) return command
    return exit === '0'
      ? `${command} · done`
      : exit === 'stopped'
        ? `${command} · stopped`
        : exit === 'needs input'
          ? `${command} · needs you`
          : `${command} · exit ${exit}`
  }
  if (failed && !first) return 'This step failed. Open it for details.'
  return first.length > 140 ? `${first.slice(0, 137)}…` : first
}
