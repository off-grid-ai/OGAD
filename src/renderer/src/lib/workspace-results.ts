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
  // A read's text is the file itself: the row shows only our "<path> (N lines)" header, never content
  // (a PDF's text or an older read_file result has no header).
  if (name === 'read_file' && !/ \(\d+ lines\)$/.test(first))
    return failed ? 'The file could not be read.' : 'Read the selected file.'
  return first.length > 140 ? `${first.slice(0, 137)}…` : first
}
