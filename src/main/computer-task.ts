// "Run it on my computer" (@offgrid/sync computer-task.ts): a paired phone hands this computer a
// task; the computer's own assistant does it with its files, terminal and connectors, and the
// answer goes back to the phone's chat.
//
// It runs as a routine: nobody is at this computer to ask, so anything the task wants to change (a
// file write, a command, a send) waits in Approvals. Approvals sync, so the phone that asked shows
// them too and can answer there.

import {
  RUN_ON_COMPUTER_BUDGET_MS,
  parseRunOnComputerArgs
} from '@offgrid/sync'

export interface ComputerTaskChatResult {
  answer: string
  toolCalls: ReadonlyArray<{ status?: string }>
}

/** The assistant turn, run headless: toolChat with this computer's tools. */
export type ComputerTaskChat = (
  goal: string,
  options: {
    actionSource: 'routine'
    conversationId: string
    connectors: boolean
    signal: AbortSignal
  }
) => Promise<ComputerTaskChatResult>

export interface ComputerTaskResult {
  text: string
  isError: boolean
}

/** Run one task from a phone. Never throws: the phone gets an answer it can show. */
export async function runComputerTask(
  args: unknown,
  conversationId: string,
  chat: ComputerTaskChat,
  budgetMs = RUN_ON_COMPUTER_BUDGET_MS
): Promise<ComputerTaskResult> {
  const parsed = parseRunOnComputerArgs(args)
  if ('error' in parsed) return { text: parsed.error, isError: true }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budgetMs)
  try {
    const result = await chat(parsed.goal, {
      actionSource: 'routine',
      conversationId,
      connectors: true,
      signal: controller.signal
    })
    const waiting = result.toolCalls.filter((call) => call.status === 'pending').length
    const answer = result.answer.trim() || 'Done.'
    const note =
      waiting > 0
        ? `\n\n${waiting === 1 ? '1 change is' : `${waiting} changes are`} waiting for your approval. Answer on your phone or your computer.`
        : ''
    return { text: `${answer}${note}`, isError: false }
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        text: 'Your computer ran out of time on this task. Try a smaller part of it.',
        isError: true
      }
    }
    const reason = error instanceof Error && error.message ? ` ${error.message}` : ''
    return { text: `Your computer could not finish this task.${reason}`, isError: true }
  } finally {
    clearTimeout(timer)
  }
}
