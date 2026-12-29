import { buildLaunchArgs } from '../../llm/settings-math'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  engineFolder,
  extraEngineModels,
  lemonadeModels,
  LemonadeProcess,
  type HostModel,
  lemonadeChatOptions,
  lemonadeConfig,
  servedBy,
  startsOnThisSystem
} from '../lemonade-process'

const file = (name: string): { name: string; path: string } => ({ name, path: `/m/${name}` })

describe('the installed models Lemonade is told about', () => {
  it('maps chat, vision, speech and one-file picture models to the engine that runs each', () => {
    const out = lemonadeModels([
      { id: 'org/chat', kind: 'text', files: [file('chat-Q4.gguf')] },
      { id: 'org/see', kind: 'vision', files: [file('see.gguf'), file('mmproj-see.gguf')] },
      { id: 'whisper-base', kind: 'transcription', files: [file('ggml-base.bin')] },
      { id: 'dream', kind: 'image', files: [file('dream.safetensors')] },
      { id: 'search', kind: 'embedding', files: [file('search.gguf')] },
      { id: 'order', kind: 'reranking', files: [file('order.gguf')] },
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
      order: { recipe: 'llamacpp', labels: ['custom', 'reranking'], checkpoint: '/m/order.gguf' },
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

describe('models our core has no form of', () => {
  const models: HostModel[] = [
    { id: 'both', kind: 'embedding', files: [file('both.gguf')] },
    { id: 'both', kind: 'embedding', files: [file('model.onnx')] },
    { id: 'hub', kind: 'embedding', files: [file('model.onnx')] },
    { id: 'voices', kind: 'voice', files: [], checkpoints: { main: '/v', bundled: '/app/v' } }
  ]

  it('go to the extra engines the engine folder has, and never replace our own form', () => {
    expect(lemonadeModels(models, ['onnxruntime', 'executorch'])).toMatchObject({
      both: { recipe: 'llamacpp' },
      hub: { recipe: 'onnxruntime', labels: ['custom', 'embeddings'], checkpoint: '/m/model.onnx' },
      voices: { recipe: 'executorch', checkpoints: { main: '/v', bundled: '/app/v' } }
    })
  })

  it('are found in the models folder by what is in it, and go to the engine that runs them', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'))
    fs.writeFileSync(path.join(folder, 'small.litertlm'), '')
    fs.writeFileSync(path.join(folder, 'chat.gguf'), '')
    fs.mkdirSync(path.join(folder, 'on-the-neural-engine'))
    fs.writeFileSync(path.join(folder, 'on-the-neural-engine', 'meta.yaml'), '')
    fs.mkdirSync(path.join(folder, 'pictures'))
    const found = extraEngineModels(folder)
    expect(lemonadeModels(found, ['anemll', 'litert'])).toEqual({
      'small.litertlm': {
        recipe: 'litert',
        checkpoint: path.join(folder, 'small.litertlm'),
        labels: ['custom'],
        source: 'local_path'
      },
      'on-the-neural-engine': {
        recipe: 'anemll',
        checkpoint: path.join(folder, 'on-the-neural-engine'),
        labels: ['custom'],
        source: 'local_path'
      }
    })
    expect(lemonadeModels(found)).toEqual({})
    expect(extraEngineModels(path.join(folder, 'missing'))).toEqual([])
  })

  it('are MLX models only when MLX saved them', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'))
    const save = (name: string, header: string, config = true): void => {
      fs.mkdirSync(path.join(folder, name))
      const length = Buffer.alloc(8)
      length.writeBigUInt64LE(BigInt(header.length))
      const file = path.join(folder, name, 'model.safetensors')
      fs.writeFileSync(file, Buffer.concat([length, Buffer.from(header)]))
      if (config) fs.writeFileSync(path.join(folder, name, 'config.json'), '{}')
    }
    save('qwen-4bit', '{"__metadata__":{"format":"mlx"}}')
    save('from-pytorch', '{"__metadata__":{"format":"pt"}}')
    save('unmarked', '{}')
    save('damaged', '{"__meta')
    save('no-config', '{"__metadata__":{"format":"mlx"}}', false)
    const found = extraEngineModels(folder)
    expect(lemonadeModels(found, ['mlx'])).toEqual({
      'qwen-4bit': {
        recipe: 'mlx',
        checkpoint: path.join(folder, 'qwen-4bit'),
        labels: ['custom'],
        source: 'local_path'
      }
    })
    expect(lemonadeModels(found, ['litert'])).toEqual({})
  })

  it('are offered only on a macOS their engine can start on', () => {
    const on = (release: string): string[] =>
      ['llamacpp', 'litert', 'onnxruntime', 'mlx', 'executorch', 'anemll'].filter((recipe) =>
        startsOnThisSystem(recipe, 'darwin', release)
      )
    expect(on('22.6.0')).toEqual(['llamacpp', 'litert'])
    expect(on('23.0.0')).toEqual(['llamacpp', 'litert', 'onnxruntime'])
    expect(on('24.0.0')).toHaveLength(6)
    // Linux and Windows count their versions differently
    expect(startsOnThisSystem('executorch', 'linux', '6.8.0')).toBe(true)
    expect(startsOnThisSystem('onnxruntime', 'win32', '10.0.26100')).toBe(true)
  })

  it('are not offered by a folder without those engines', () => {
    expect(Object.keys(lemonadeModels(models))).toEqual(['both'])
  })
})

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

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

  it.each([
    { listing: 'Vulkan0: Some Card (8188 MiB, 7800 MiB free)', chip: 'vulkan' },
    { listing: 'Vulkan0: llvmpipe (LLVM 20.1) (64000 MiB, 64000 MiB free)', chip: 'cpu' },
    { listing: '(none)', chip: 'cpu' }
  ])('runs on $chip when the engine lists "$listing"', async ({ listing, chip }) => {
    const build = path.join(dir, chip + listing.length)
    const program = (name: string, script: string): void => {
      fs.mkdirSync(path.dirname(path.join(build, name)), { recursive: true })
      fs.writeFileSync(path.join(build, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    }
    program('bin/llama/llama-server', `printf 'Available devices:\\n  ${listing}\\n'`)
    program('lemond', 'exit 1')
    fs.writeFileSync(path.join(build, 'engine.json'), JSON.stringify({ backend: 'vulkan' }))
    running = new LemonadeProcess(
      () => engineFolder(build),
      async () => [],
      () => path.join(build, 'work')
    )
    await running.ensure()
    const config = JSON.parse(
      fs.readFileSync(path.join(build, 'work', 'config', 'config.json'), 'utf8')
    ) as Record<string, Record<string, string>>
    expect(config.whispercpp).toMatchObject({
      backend: chip,
      [`${chip}_bin`]: path.join(build, 'bin', 'whisper', 'whisper-server')
    })
  })

  it.skipIf(process.platform === 'win32')(
    "gives the engines the app's own ffmpeg, which Whisper needs to start",
    async () => {
      const build = path.join(dir, 'ffmpeg-build')
      const appBin = path.join(dir, 'app-bin')
      fs.mkdirSync(build, { recursive: true })
      fs.mkdirSync(appBin, { recursive: true })
      fs.writeFileSync(path.join(appBin, 'ffmpeg'), '#!/bin/sh\n', { mode: 0o755 })
      const seen = path.join(build, 'seen')
      const lemond = `#!/bin/sh\ncommand -v ffmpeg > '${seen}'\nexit 1\n`
      fs.writeFileSync(path.join(build, 'lemond'), lemond, { mode: 0o755 })
      fs.writeFileSync(path.join(build, 'engine.json'), JSON.stringify({ backend: 'cpu' }))
      const before = process.env.OFFGRID_BIN_DIR
      process.env.OFFGRID_BIN_DIR = appBin
      try {
        running = new LemonadeProcess(
          () => engineFolder(build),
          async () => [],
          () => path.join(build, 'work')
        )
        await running.ensure()
      } finally {
        if (before === undefined) delete process.env.OFFGRID_BIN_DIR
        else process.env.OFFGRID_BIN_DIR = before
      }
      expect(fs.readFileSync(seen, 'utf8').trim()).toBe(path.join(appBin, 'ffmpeg'))
    }
  )

  it.skipIf(process.platform === 'win32')(
    'is down, and starts again, once a signal kills lemond',
    async () => {
      const build = path.join(dir, 'killed-build')
      fs.mkdirSync(build, { recursive: true })
      const pidFile = path.join(build, 'pid')
      const server = path.join(build, 'server.cjs')
      fs.writeFileSync(
        server,
        `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
require('http').createServer((_, res) => res.end('{}')).listen(port, '127.0.0.1')`
      )
      fs.writeFileSync(
        path.join(build, 'lemond'),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)} "$@"\n`,
        { mode: 0o755 }
      )
      fs.writeFileSync(path.join(build, 'engine.json'), JSON.stringify({ backend: 'cpu' }))
      running = new LemonadeProcess(
        () => engineFolder(build),
        async () => [],
        () => path.join(build, 'work')
      )
      const first = await running.ensure()
      expect(first).toBeDefined()
      expect(running.running).toBe(true)

      const pid = Number(fs.readFileSync(pidFile, 'utf8'))
      process.kill(pid, 'SIGKILL')
      while (isAlive(pid)) await new Promise((resolve) => setTimeout(resolve, 20))
      await new Promise((resolve) => setTimeout(resolve, 50)) // the child's exit event

      expect(running.running).toBe(false)
      const again = await running.ensure()
      expect(again).toBeDefined()
      expect(Number(fs.readFileSync(pidFile, 'utf8'))).not.toBe(pid)
    }
  )

  it('says so and carries on when lemond cannot start', async () => {
    fs.writeFileSync(path.join(dir, 'engine.json'), '{"backend":"vulkan"}')
    running = new LemonadeProcess(
      () => engineFolder(dir),
      async () => [],
      () => path.join(dir, 'w')
    )
    expect(await running.ensure()).toBeUndefined()
    expect(running.down).toMatchObject({ device: 'vulkan', models: [] })
    expect(running.down?.reason).toContain('did not start')
  })
})

describe("the app's chat settings on Lemonade", () => {
  const argv = buildLaunchArgs({
    modelPath: '/m/chat.gguf',
    mmProjPath: '/m/mmproj.gguf',
    port: 8439,
    effectiveCtxSize: 16384,
    gpuLayers: 'auto',
    flashAttn: true,
    kvCacheType: 'q8_0',
    threads: undefined,
    batchSize: undefined,
    speculativeDecoding: 'dflash',
    draftModelPath: '/my models/draft.gguf',
    reportModelPlacement: true
  })

  it('hands the selected model its context, memory and draft settings', () => {
    const { ctx_size, llamacpp_args } = lemonadeChatOptions(argv, true)
    expect(ctx_size).toBe(16384)
    expect(llamacpp_args).toContain('--cache-type-k q8_0 --cache-type-v q8_0')
    expect(llamacpp_args).toContain('--spec-draft-model "/my models/draft.gguf"')
    expect(llamacpp_args).not.toMatch(/8439|chat\.gguf|mmproj|--parallel/)
  })

  it("does not give another model the selected one's draft", () => {
    const { llamacpp_args } = lemonadeChatOptions(argv, false)
    expect(llamacpp_args).toContain('--cache-type-k q8_0')
    expect(llamacpp_args).not.toContain('draft')
  })
})

describe("a Mac's MLX engine folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lemonade-mlx-'))
  const folderAt = (name: string, json: object): string => {
    const at = path.join(dir, name)
    fs.mkdirSync(at, { recursive: true })
    fs.writeFileSync(path.join(at, 'engine.json'), JSON.stringify(json))
    return at
  }
  let running: LemonadeProcess | undefined
  afterEach(() => running?.stop())

  it('serves only the engines it names, on its chip', () => {
    const at = folderAt('mac', { serves: ['mlx'], chip: 'metal', models: [] })
    expect(engineFolder(at)).toMatchObject({ dir: at, backend: 'metal', only: ['mlx'] })
  })

  it('is no folder at all without its chip, or with nothing to serve', () => {
    expect(engineFolder(folderAt('no-chip', { serves: ['mlx'] }))).toBeNull()
    expect(engineFolder(folderAt('nothing', { serves: [], chip: 'metal' }))).toBeNull()
  })

  it("leaves every GGUF to the app's own llama.cpp and tells Lemonade of MLX models alone", () => {
    const folder = engineFolder(folderAt('mac', { serves: ['mlx'], chip: 'metal' }))!
    const models: HostModel[] = [
      { id: 'org/chat', kind: 'text', files: [file('chat-Q4.gguf')] },
      { id: 'qwen-mlx', kind: 'text', files: [file('qwen-mlx')], recipe: 'mlx' },
      { id: 'phone.litertlm', kind: 'text', files: [file('phone.litertlm')], recipe: 'litert' }
    ]
    expect(servedBy(folder, models).map(({ id }) => id)).toEqual(['qwen-mlx'])
    const every = engineFolder(folderAt('linux', { backend: 'vulkan' }))!
    expect(servedBy(every, models)).toHaveLength(3)
  })

  it('starts no llama.cpp, image or speech engine of its own', () => {
    const folder = engineFolder(folderAt('mac', { serves: ['mlx'], chip: 'metal' }))!
    const config = lemonadeConfig(folder, 'metal', 13_620)
    expect(config).not.toHaveProperty('llamacpp')
    expect(config).not.toHaveProperty('sdcpp')
    expect(config).not.toHaveProperty('whispercpp')
    expect(config).toMatchObject({ offline: true, no_fetch_executables: true })
  })

  it('offers MLX on a Mac that can run it before the folder is there, and nowhere else', () => {
    running = new LemonadeProcess(
      () => null,
      async () => [],
      () => dir,
      () => true
    )
    expect(running.mlx).toEqual({ state: 'missing' })
    const elsewhere = new LemonadeProcess(
      () => null,
      async () => [],
      () => dir,
      () => false
    )
    expect(elsewhere.mlx).toBeUndefined()
  })

  it('downloads the folder first, saying how far it is, and says why when it does not arrive', async () => {
    running = new LemonadeProcess(
      () => null,
      async () => [],
      () => dir,
      () => true
    )
    const seen: unknown[] = []
    const done = await running.addMlx(
      async (percent, waiting) => {
        waiting()
        percent(40)
        percent(100)
      },
      () => seen.push(running!.mlx)
    )
    // Behind another engine download it says it waits, then counts once its own download starts.
    expect(seen).toContainEqual({ state: 'installing', step: 'engine', percent: 0, waiting: true })
    expect(seen).toContainEqual({ state: 'installing', step: 'engine', percent: 40 })
    expect(done).toEqual({ state: 'missing', error: 'The MLX engine did not download.' })
    expect(running.mlx).toEqual({ state: 'missing' })
  })

  it.skipIf(process.platform === 'win32')(
    'goes on to install MLX once the folder has arrived',
    async () => {
      let at: string | null = null
      running = new LemonadeProcess(
        () => engineFolder(at),
        async () => [],
        () => path.join(dir, 'work'),
        () => true
      )
      const seen: unknown[] = []
      const done = await running.addMlx(
        async () => {
          at = folderAt('arrived', { serves: ['mlx'], chip: 'metal' })
          fs.writeFileSync(path.join(at, 'lemond'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
        },
        () => seen.push(running!.mlx)
      )
      expect(seen).toContainEqual({ state: 'installing', step: 'mlx', percent: 0 })
      // This lemond quits at once, so the install stops there, with the reason replies carry.
      expect(done).toMatchObject({
        state: 'missing',
        error: expect.stringContaining('did not start')
      })
    }
  )
})
