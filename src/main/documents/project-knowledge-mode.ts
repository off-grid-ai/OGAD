import type { ProjectDocumentsMode } from '@offgrid/rag/documents'

/**
 * Settings → Text → Project knowledge. Relevant passages (the default) searches the knowledge base
 * for every question and adds the best passages: a small model rarely calls its search tool on its
 * own, so leaving the knowledge base to it meant project chats answered without their files. When
 * needed leaves it to the model's search tool; Every answer reads it all.
 */
export function projectDocumentsMode(saved: unknown): ProjectDocumentsMode {
  return saved === 'when-needed' || saved === 'every-answer' ? saved : 'relevant'
}

export type { ProjectDocumentsMode }
