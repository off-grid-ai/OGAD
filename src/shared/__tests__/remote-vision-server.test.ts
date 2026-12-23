import { describe, expect, it } from 'vitest'
import {
  isRemoteChatModel,
  remoteCatalogRole,
  remoteModalityFromName,
  parseRemoteVisionModelId,
  remoteVisionApiBase,
  remoteVisionEndpoint,
  remoteVisionInventoryModels,
  remoteVisionModelId,
  remoteVisionProviderForEndpoint
} from '../remote-vision-server'

describe('remoteVisionEndpoint', () => {
  it.each([
    ['ollama', 'http://127.0.0.1:11434/v1'],
    ['lmstudio', 'http://127.0.0.1:1234/v1'],
    ['ogad', 'http://127.0.0.1:7878/v1']
  ] as const)('uses the Mobile-compatible default for %s', (provider, expected) => {
    expect(remoteVisionEndpoint(provider, '')).toBe(expected)
  })

  it('normalizes a custom OpenAI-compatible base URL', () => {
    expect(remoteVisionEndpoint('custom', 'https://models.example/v1///')).toBe(
      'https://models.example/v1'
    )
  })

  it('keeps local inference free of a remote endpoint', () => {
    expect(remoteVisionEndpoint('local', 'https://models.example/v1')).toBe('')
  })
})

describe('remote server form normalization', () => {
  it('adds the OpenAI-compatible API prefix only when it is missing', () => {
    expect(remoteVisionApiBase('http://192.168.1.50:7878')).toBe('http://192.168.1.50:7878/v1')
    expect(remoteVisionApiBase('https://models.example/v1/')).toBe('https://models.example/v1')
  })

  it('keeps provider detection internal to the connection owner', () => {
    expect(remoteVisionProviderForEndpoint('http://localhost:11434/v1')).toBe('ollama')
    expect(remoteVisionProviderForEndpoint('https://openrouter.ai/api/v1')).toBe('openrouter')
    expect(remoteVisionProviderForEndpoint('https://models.example/v1')).toBe('custom')
  })
})

describe('remote model inventory ids', () => {
  it('round-trips server and model ids without collisions', () => {
    const id = remoteVisionModelId('home:server', 'google/gemma 4:e12b')
    expect(parseRemoteVisionModelId(id)).toEqual({
      serverId: 'home:server',
      modelId: 'google/gemma 4:e12b'
    })
  })

  it('rejects local and malformed ids', () => {
    expect(parseRemoteVisionModelId('google/gemma-4')).toBeNull()
    expect(parseRemoteVisionModelId('remote-vision:only-one-part')).toBeNull()
  })

  it('projects saved servers into available remote vision models', () => {
    expect(
      remoteVisionInventoryModels([
        {
          id: 'home',
          name: 'Home server',
          provider: 'custom',
          endpoint: 'https://models.example/v1',
          model: 'google/gemma-4',
          hasApiKey: true,
          screenFramesAllowed: true
        }
      ])
    ).toEqual([
      expect.objectContaining({
        id: 'remote-vision:home:google%2Fgemma-4',
        name: 'Gemma 4',
        kind: 'vision',
        org: 'Home server',
        files: [],
        tags: ['Remote'],
        remoteServerId: 'home'
      })
    ])
  })

  it("lists a server's Computer Use roles as its Computer Use models, once each", () => {
    const models = remoteVisionInventoryModels([
      {
        id: 'router',
        name: 'OpenRouter',
        provider: 'custom',
        endpoint: 'https://models.example/v1',
        model: 'google/gemini-flash',
        roleModels: { grounding: 'bytedance/ui-tars-7b', decision: 'google/gemini-flash' },
        hasApiKey: true,
        screenFramesAllowed: true
      }
    ])
    expect(models.map((m) => [m.remoteModelId, m.kind])).toEqual([
      ['google/gemini-flash', 'vision'],
      // The decision model is the text model too: it is listed once, as text.
      ['bytedance/ui-tars-7b', 'computer_use']
    ])
    // A decision model is tagged as local deciders are, so no list offers it as a grounder.
    const decider = remoteVisionInventoryModels([
      {
        id: 'router',
        name: 'OpenRouter',
        provider: 'custom',
        endpoint: 'https://models.example/v1',
        model: 'google/gemini-flash',
        roleModels: { decision: 'typesafe/jev' },
        hasApiKey: true,
        screenFramesAllowed: true
      }
    ]).find((m) => m.remoteModelId === 'typesafe/jev')
    expect(decider?.tags).toEqual(['Remote', 'Decision'])
  })
})

describe('remote model display names', () => {
  it.each([
    [
      '/workspace/models/Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf',
      undefined,
      'Qwen3.8 Flash Next GSQ RCO'
    ],
    ['/workspace/models/Qwen-Q4_K.gguf', '/workspace/models/Qwen-Q4_K.gguf', 'Qwen'],
    ['C:\\models\\Qwen-Q4_K.gguf', undefined, 'Qwen'],
    ['/workspace/models/Qwen-Q4_K.gguf', 'My Qwen model', 'My Qwen model'],
    ['vendor/model-name', undefined, 'Model name'],
    ['vendor/model-name', '  ', 'Model name']
  ])('shows a name for %s while preserving its routing ID', (id, name, expected) => {
    const [model] = remoteVisionInventoryModels([
      {
        id: 'server',
        name: 'GPU server',
        provider: 'ogad',
        endpoint: 'http://localhost:7878/v1',
        model: id,
        hasApiKey: false,
        screenFramesAllowed: false,
        modelCatalog: name === undefined ? [] : [{ id, name, kind: 'text' }]
      }
    ])
    if (!model) throw new Error('Remote model is missing')
    expect(model.name).toBe(expected)
    expect(model.remoteModelId).toBe(id)
    expect(parseRemoteVisionModelId(model.id)).toEqual({ serverId: 'server', modelId: id })
  })
})

describe('isRemoteChatModel', () => {
  // As an Off Grid gateway lists them: its chat model, a grounder labelled "vision" and a decider
  // labelled "chat", which the import reads as text alike.
  const qwen = { id: 'Qwen3.8-27B-UD-Q4_K_M.gguf', name: 'Qwen3.8 27B', kind: 'text' as const }
  const uiMate = {
    id: 'bartowski/tencent_UI-Mate-27B-GGUF',
    name: 'UI-Mate-27B',
    kind: 'text' as const,
    inputModalities: ['text', 'image'],
    outputModalities: ['text']
  }
  const kev = {
    id: 'jaredpalmer/kev-4b',
    name: 'Kev 4B',
    kind: 'text' as const,
    inputModalities: ['text'],
    outputModalities: ['decisions']
  }

  it('offers only chat models for chat, never a grounder or a decider', () => {
    expect([qwen, uiMate, kev].filter(isRemoteChatModel)).toEqual([qwen])
  })

  it('names the role each Computer Use specialist plays', () => {
    expect(remoteCatalogRole(uiMate)).toBe('grounding')
    expect(remoteCatalogRole(kev)).toBe('decision')
    expect(remoteCatalogRole(qwen)).toBeNull()
  })

  it('trusts the role an Off Grid gateway declares, whatever the model is named', () => {
    const declared = { id: 'acme/clicker-7b', kind: 'text' as const, role: 'grounding' as const }
    expect(isRemoteChatModel(declared)).toBe(false)
    expect(remoteCatalogRole(declared)).toBe('grounding')
  })

  it('keeps image, voice and transcription models out of chat', () => {
    expect(isRemoteChatModel({ id: 'qwen_image_2.1-Q4_K.gguf', kind: 'image' })).toBe(false)
  })
})

describe('remoteModalityFromName', () => {
  it('reads speech, transcription and video engines a plain /v1/models lists by id only', () => {
    // Kokoro-FastAPI lists exactly these; they used to land in the chat list.
    for (const id of ['kokoro', 'tts-1', 'tts-1-hd', 'hexgrad/Kokoro-82M', 'gpt-4o-mini-tts'])
      expect(remoteModalityFromName(id)).toBe('voice')
    for (const id of ['whisper-1', 'Systran/faster-whisper-small', 'gpt-4o-transcribe'])
      expect(remoteModalityFromName(id)).toBe('transcription')
    for (const id of ['sora-2', 'Wan-AI/Wan2.2-T2V-A14B', 'ltx-2'])
      expect(remoteModalityFromName(id)).toBe('video')
  })

  it('says nothing about chat models, even ones whose names contain those letters', () => {
    for (const id of ['llama3.2', 'qwen2.5-7b-instruct', 'gpt-4o', 'mistral-small', 'stts-chat-7b', 'taiwan-llm-7b'])
      expect(remoteModalityFromName(id)).toBeUndefined()
  })

  it('reads the model name, not the folder it is kept in', () => {
    expect(remoteModalityFromName('/home/piper/models/Qwen3-8B.gguf')).toBeUndefined()
    expect(remoteModalityFromName('C:\\voices\\tts\\Llama-3.2-3B.gguf')).toBeUndefined()
    expect(remoteModalityFromName('/models/whisper/mistral-7b.gguf')).toBeUndefined()
  })
})
