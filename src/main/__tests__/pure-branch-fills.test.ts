// Remaining single-branch fills for two already-well-covered pure modules. Each
// case targets one uncovered branch left by the module's main test file:
//   - llama-error: an engine too old for the model that did not name its architecture.
//   - chat-health: "ready" when there is no active model (the ?? undefined branch).
import { describe, it, expect } from 'vitest'
import { failureWords } from '../llama-error'
import { decideChatStatus } from '../chat-health'

describe('failureWords - an engine that named no architecture', () => {
  it('says the model is too new without an empty pair of brackets', () => {
    const reason = failureWords('engine_outdated')
    expect(reason).toContain('This model is too new for this version of Off Grid AI.')
    expect(reason).not.toContain('(')
  })
})

describe('decideChatStatus - ready with no active model', () => {
  it('returns ready with undefined detail when activeModel is null', () => {
    expect(
      decideChatStatus({ healthy: true, loading: false, modelsExist: true, activeModel: null })
    ).toEqual({ status: 'ready', detail: undefined })
  })

  it('returns ready with undefined detail when activeModel is omitted', () => {
    expect(decideChatStatus({ healthy: true, loading: false, modelsExist: true })).toEqual({
      status: 'ready',
      detail: undefined
    })
  })
})
