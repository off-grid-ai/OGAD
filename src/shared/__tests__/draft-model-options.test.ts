import { describe, expect, it } from 'vitest'
import { installedDraftModels } from '../text-settings-rules'

const qwen08 = {
  id: 'qwen3.5-0.8b',
  name: 'Qwen 3.5 0.8B',
  kind: 'text',
  files: [{ name: 'Qwen3.5-0.8B-Q4_K_M.gguf' }]
}

describe('Draft model choices', () => {
  it('names a downloaded draft model by its model name', () => {
    const { draft } = installedDraftModels(
      [{ ...qwen08, tags: ['Downloaded'] }],
      'qwen3.5-2b',
      {},
      ['Qwen3.5-0.8B-Q4_K_M.gguf'],
      []
    )
    expect(draft).toEqual([{ value: 'Qwen3.5-0.8B-Q4_K_M.gguf', label: 'Qwen 3.5 0.8B' }])
  })

  it('names a hand-added file after the catalog model that ships it', () => {
    const { draft } = installedDraftModels(
      [qwen08],
      'qwen3.5-2b',
      {},
      ['Qwen3.5-0.8B-Q4_K_M.gguf'],
      []
    )
    expect(draft[0]?.label).toBe('Qwen 3.5 0.8B')
  })

  it('keeps the file name for a file no catalog model lists', () => {
    const { draft } = installedDraftModels([qwen08], 'qwen3.5-2b', {}, ['my-own-draft.gguf'], [])
    expect(draft[0]?.label).toBe('my-own-draft')
  })
})
