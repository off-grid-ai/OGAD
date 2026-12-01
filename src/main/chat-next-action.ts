import { ipcMain } from 'electron'
import {
  cleanSuggestion,
  NEXT_MESSAGE_MAX_TOKENS,
  suggestionAfterThought,
  suggestionMessages,
  thoughtOf
} from '../shared/chat-next-action'
import { backgroundJob, modalityQueue } from './modality-queue/queue'

// Models that reasoned even with thinking off and still gave no suggestion when handed their own
// thought back. Asking them again only spends the engine, so they get no suggestion this session.
const thinksAnyway = new Set<string>()

/** Optional follow-up work never delays saving or displaying the completed reply. */
export function setupChatNextActionIpc(): void {
  ipcMain.handle('chat:suggest-next', async (_event, asked: unknown, answer: unknown) => {
    if (
      typeof asked !== 'string' ||
      typeof answer !== 'string' ||
      !asked.trim() ||
      !answer.trim()
    ) {
      return null
    }
    const signal = AbortSignal.timeout(15_000)
    try {
      return await modalityQueue.run(backgroundJob('chat suggestion'), async () => {
        signal.throwIfAborted()
        const { llm } = await import('./llm')
        const model = llm.textModelKey()
        if (thinksAnyway.has(model)) return null
        const opts = { temperature: 0.3, disableThinking: true, keepThought: true, signal }
        const messages = suggestionMessages({ asked, answer, surface: 'desktop' })
        const raw = await llm.chatMessages(messages, 15_000, NEXT_MESSAGE_MAX_TOKENS, opts)
        const first = cleanSuggestion(raw)
        const thought = thoughtOf(raw)
        if (first || !thought) return first
        // It reasoned anyway: give it the thought back as finished, so it answers next.
        const again = await llm.chatMessages(
          suggestionAfterThought(messages, thought),
          15_000,
          NEXT_MESSAGE_MAX_TOKENS,
          opts
        )
        const second = cleanSuggestion(again)
        if (!second) thinksAnyway.add(model)
        return second
      })
    } catch {
      return null
    }
  })
}
