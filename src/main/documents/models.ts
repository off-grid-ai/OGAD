// EmbedPort and RerankPort adapters over the shared embedding worker: the multilingual embedder for
// passages and questions (the one memory search uses, with the prefixes it was trained on), and the
// ms-marco cross-encoder for reranking.

import type { EmbedPort, RerankPort } from '@offgrid/rag/documents'
import { embeddings } from '../embeddings'
import { DOCUMENT_EMBEDDER, DOCUMENT_EMBEDDER_SPEC } from '../embedding-models'

/** How long the model stays loaded after the last indexing batch (on-demand residency). */
const HOLD_AFTER_MS = 30_000

let release: (() => void) | null = null
let releaseTimer: ReturnType<typeof setTimeout> | null = null

/** Keep the embedding worker loaded across an ingest; let it go shortly after the last batch. */
function holdDuringIngest(): void {
  release ??= embeddings.hold()
  if (releaseTimer) clearTimeout(releaseTimer)
  releaseTimer = setTimeout(() => {
    release?.()
    release = null
    releaseTimer = null
  }, HOLD_AFTER_MS)
  releaseTimer.unref()
}

// No `answersFrom` here, on purpose: this model's scores do not tell a reworded question from an unrelated
// one. Measured 27 Dec 2026 on 32 reworded questions in five languages and 38 unrelated ones: a sentence
// cut-off of 0.78 kept 23 and let in 13; 0.81 kept 9 and let in 1. The re-ranker kept 11 of the 20 English
// ones at 0.01 (4 let in) and none in other languages. The phone's cut-offs are for MiniLM, on another scale.
export const documentEmbedder: EmbedPort = {
  embedder: DOCUMENT_EMBEDDER,
  async embedPassages(texts) {
    holdDuringIngest()
    return embeddings.embedDocumentTexts(
      texts.map((text) => `${DOCUMENT_EMBEDDER_SPEC.passagePrefix}${text}`)
    )
  },
  async embedQuery(text) {
    const [vector] = await embeddings.embedDocumentTexts(
      [`${DOCUMENT_EMBEDDER_SPEC.queryPrefix}${text}`],
      {
        interactive: true
      }
    )
    return vector ?? []
  }
}

export const documentReranker: RerankPort = {
  rerank: (query, passages) => embeddings.rerank(query, passages)
}
