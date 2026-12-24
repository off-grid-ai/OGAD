import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { engineFolder, lemonadeModels, LemonadeProcess, type HostModel } from '../lemonade-process'

const file = (name: string): { name: string; path: string } => ({ name, path: `/m/${name}` })

describe('the installed models Lemonade is told about', () => {
  it('maps chat, vision, speech and one-file picture models to the engine that runs each', () => {
    const out = lemonadeModels([
      { id: 'org/chat', kind: 'text', files: [file('chat-Q4.gguf')] },
      { id: 'org/see', kind: 'vision', files: [file('see.gguf'), file('mmproj-see.gguf')] },
      { id: 'whisper-base', kind: 'transcription', files: [file('ggml-base.bin')] },
      { id: 'dream', kind: 'image', files: [file('dream.safetensors')] },
      { id: 'search', kind: 'embedding', files: [file('search.gguf')] },
      {
        id: 'clip.gguf',
        kind: 'video',
        files: [],
        checkpoints: { main: '/m/clip.gguf', vae: '/m/v' }
      },
      { id: 'kokoro', kind: 'voice', files: [file('kokoro.gguf'), file('mmproj-kokoro.gguf')] }
    ])
    expect(out).toMatchObject({
      'org/chat': { recipe: 'llamacpp', checkpoint: '/m/chat-Q4.gguf' },
      'org/see': {
        recipe: 'llamacpp',
        labels: ['custom', 'vision'],
        checkpoints: { main: '/m/see.gguf', mmproj: '/m/mmproj-see.gguf' }
      },
      'whisper-base': { recipe: 'whispercpp', checkpoint: '/m/ggml-base.bin' },
      dream: { recipe: 'sd-cpp', checkpoint: '/m/dream.safetensors' },
      'clip.gguf': { recipe: 'sd-cpp', labels: ['custom', 'video'], checkpoints: { vae: '/m/v' } },
      search: { recipe: 'llamacpp', labels: ['custom', 'embeddings'] },
      kokoro: { recipe: 'llamacpp', labels: ['custom', 'tts'] }
    })
  })

  it('leaves out models whose files do not say how they fit together', () => {
    const models: HostModel[] = [
      { id: 'parts', kind: 'image', files: [file('unet.gguf'), file('vae.safetensors')] },
      { id: 'voice', kind: 'voice', files: [file('voice.onnx')] },
      { id: 'other-stt', kind: 'transcription', files: [file('encoder.onnx')] }
    ]
    expect(lemonadeModels(models)).toEqual({})
  })
})

describe('starting Lemonade', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lemonade-'))
  let running: LemonadeProcess | undefined
  afterEach(() => running?.stop())

  it('stays off in a build without the engine folder', async () => {
    expect(engineFolder(dir)).toBeNull()
    running = new LemonadeProcess(
      () => null,
      async () => [],
      () => dir
    )
    expect(await running.ensure()).toBeUndefined()
  })

  it('finds the search and voice models that ship beside the engines', () => {
    const models = [{ id: 'search', kind: 'embedding', files: ['search.gguf'] }]
    fs.writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({ backend: 'vulkan', models }))
    expect(engineFolder(dir)?.models[0]?.files[0]?.path).toBe(
      path.join(dir, 'models', 'search.gguf')
    )
  })

  it('says so and carries on when lemond cannot start', async () => {
    fs.writeFileSync(path.join(dir, 'engine.json'), '{"backend":"vulkan"}')
    running = new LemonadeProcess(
      () => engineFolder(dir),
      async () => [],
      () => path.join(dir, 'w')
    )
    expect(await running.ensure()).toBeUndefined()
  })
})
