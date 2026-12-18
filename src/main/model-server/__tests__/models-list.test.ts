import { describe, it, expect } from 'vitest'
import { tagLlmEntry, tagLlmEntries, modelEntry, ollamaMirror, specialistModelEntries, installedTextModelEntries, installedImageModelEntries, leadWithActiveChatModel, liveChatCapabilities, embeddingModelEntry } from '../models-list'

describe('remote specialist discovery', () => {
  it('advertises installed grounding and decision models without exposing missing models or Chat twice', () => {
    const catalog = [
      { id: 'ui-mate', name: 'UI-Mate', kind: 'computer_use' },
      { id: 'kev', name: 'Kev', kind: 'computer_use', tags: ['Decision'] },
      { id: 'missing', name: 'Missing', kind: 'computer_use' },
      { id: 'chat', name: 'Chat', kind: 'chat' }
    ]
    expect(specialistModelEntries(catalog, ['ui-mate', 'kev', 'chat'], 1)).toEqual([
      { id: 'ui-mate', name: 'UI-Mate', kind: 'grounding_specialist', object: 'model', owned_by: 'off-grid', created: 1, capabilities: ['vision'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
      { id: 'kev', name: 'Kev', kind: 'decision_specialist', object: 'model', owned_by: 'off-grid', created: 1, architecture: { input_modalities: ['text'], output_modalities: ['decisions'] } }
    ])
  })
})

describe('tagLlmEntry', () => {
  it('tags an entry with multimodal capability as vision', () => {
    expect(tagLlmEntry({ id: 'm', capabilities: ['multimodal'] })).toEqual({
      id: 'm',
      capabilities: ['multimodal'],
      kind: 'vision'
    })
  })

  it('tags an entry advertising vision as vision', () => {
    expect(tagLlmEntry({ id: 'm', capabilities: ['vision'] }).kind).toBe('vision')
  })

  it('tags an entry with neither as chat', () => {
    expect(tagLlmEntry({ id: 'm', capabilities: ['completion'] }).kind).toBe('chat')
  })

  it('tags an entry with no capabilities array as chat', () => {
    expect(tagLlmEntry({ id: 'm' }).kind).toBe('chat')
    expect(tagLlmEntry({ id: 'm', capabilities: 'nope' }).kind).toBe('chat')
  })

  it('preserves the original fields', () => {
    expect(tagLlmEntry({ id: 'm', object: 'model', extra: 1 })).toMatchObject({
      id: 'm',
      object: 'model',
      extra: 1
    })
  })
})

describe('tagLlmEntries', () => {
  it('tags every entry', () => {
    const out = tagLlmEntries([
      { id: 'a', capabilities: ['vision'] },
      { id: 'b', capabilities: [] }
    ])
    expect(out.map((m) => m.kind)).toEqual(['vision', 'chat'])
  })

  it('returns an empty list unchanged', () => {
    expect(tagLlmEntries([])).toEqual([])
  })
})

describe('modelEntry', () => {
  it('builds a canonical entry', () => {
    expect(modelEntry('kokoro', 'speech', 1000)).toEqual({
      id: 'kokoro',
      object: 'model',
      created: 1000,
      owned_by: 'off-grid',
      kind: 'speech'
    })
  })

  it('folds in extra fields (e.g. voices)', () => {
    expect(modelEntry('kokoro', 'speech', 1000, { voices: ['a', 'b'] })).toMatchObject({
      id: 'kokoro',
      kind: 'speech',
      voices: ['a', 'b']
    })
  })
})

describe('ollamaMirror', () => {
  it('mirrors id + kind into the ollama shape', () => {
    const data = [
      { id: 'x', kind: 'chat' },
      { id: 'y', kind: 'image' }
    ]
    expect(ollamaMirror(data)).toEqual([
      { name: 'x', model: 'x', type: 'model', kind: 'chat' },
      { name: 'y', model: 'y', type: 'model', kind: 'image' }
    ])
  })

  it('mirrors an empty list', () => {
    expect(ollamaMirror([])).toEqual([])
  })
})


describe('downloaded chat inventory', () => {
  it('includes inactive downloaded chat models and excludes task, missing and remote entries', () => {
    const catalog = [
      { id: 'text', name: 'Text', kind: 'text' },
      { id: 'vision', name: 'Vision', kind: 'vision' },
      { id: 'missing', name: 'Missing', kind: 'text' },
      { id: 'kev', name: 'Kev', kind: 'computer_use' },
      { id: 'remote', name: 'Remote', kind: 'text', remoteServerId: 'server' }
    ]
    expect(installedTextModelEntries(catalog, ['text', 'vision', 'kev', 'remote'], 1)).toEqual([
      {
        id: 'text', name: 'Text', kind: 'chat', object: 'model', owned_by: 'off-grid', created: 1,
        architecture: { input_modalities: ['text'], output_modalities: ['text'] }
      },
      {
        id: 'vision', name: 'Vision', kind: 'vision', object: 'model', owned_by: 'off-grid', created: 1,
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }
      }
    ])
  })

  it('leaves local chat capabilities unknown so clients probe the model server for them', () => {
    const entries = installedTextModelEntries(
      [{ id: 'text', name: 'Text', kind: 'text' }, { id: 'vision', name: 'Vision', kind: 'vision' }],
      ['text', 'vision'],
      1
    )
    expect(entries.map((entry) => 'capabilities' in entry)).toEqual([false, false])
  })
})

describe('saved chat model in the inventory', () => {
  it('lists the saved chat model first, marks only it active, and gives every entry the served context', () => {
    const entries = leadWithActiveChatModel([{ id: 'first' }, { id: 'saved' }, { id: 'third' }], 'saved', 8192)
    expect(entries).toEqual([
      { id: 'saved', active: true, context_length: 8192 },
      { id: 'first', context_length: 8192 },
      { id: 'third', context_length: 8192 }
    ])
  })

  it('gives only the loaded model capabilities, and those are its live ones', () => {
    const entries = leadWithActiveChatModel([{ id: 'saved' }, { id: 'loaded' }], 'saved', 8192, {
      id: 'loaded',
      capabilities: ['tools']
    })
    expect(entries.map((entry) => entry.capabilities)).toEqual([undefined, ['tools']])
    expect('capabilities' in entries[0]!).toBe(false)
  })

  it('keeps the inventory order when no saved chat model is listed', () => {
    expect(leadWithActiveChatModel([{ id: 'a' }, { id: 'b' }], null, 4096).map((entry) => entry.id)).toEqual(['a', 'b'])
  })
})

describe('live chat capabilities', () => {
  it('reads vision, tools and reasoning from the llama-server properties', () => {
    expect(
      liveChatCapabilities({
        modalities: { vision: true },
        chat_template_caps: { supports_tools: true },
        chat_template: '{% if enable_thinking %}<think>{% endif %}'
      })
    ).toEqual(['vision', 'tools', 'reasoning'])
    expect(
      liveChatCapabilities({ modalities: { vision: false }, chat_template_caps: { supports_tools: false } })
    ).toEqual([])
  })

  it('reports nothing known when the properties carry no capability data', () => {
    expect(liveChatCapabilities({})).toBeNull()
  })
})

describe('installed image inventory', () => {
  it('lists every installed image model with the active pick first', () => {
    expect(
      installedImageModelEntries(
        ['flux-schnell-Q4_K_S.gguf', 'qwen-image-2.1-turbo-Q4_K_M.gguf', 'z-image-turbo-Q4_K.gguf'],
        'qwen-image-2.1-turbo-Q4_K_M.gguf',
        1
      ).map((entry) => [entry.id, entry.kind])
    ).toEqual([
      ['qwen-image-2.1-turbo-Q4_K_M.gguf', 'image'],
      ['flux-schnell-Q4_K_S.gguf', 'image'],
      ['z-image-turbo-Q4_K.gguf', 'image']
    ])
  })

  it('lists nothing when no image model is installed', () => {
    expect(installedImageModelEntries([], null, 1)).toEqual([])
  })
})

describe('search model', () => {
  it('lists the built-in search model as an embedding model a phone can choose', () => {
    expect(embeddingModelEntry('Xenova/all-MiniLM-L6-v2', 1)).toMatchObject({
      id: 'all-MiniLM-L6-v2',
      kind: 'embedding',
      architecture: { output_modalities: ['embeddings'] }
    })
  })
})
