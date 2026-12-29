import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ggufShape,
  MlxChoices,
  mlxLmLacks,
  mlxShape,
  mlxWins,
  sameModel,
  twinOf,
  type EngineMeasure,
  type InstalledForms,
  type ModelShape
} from '../mlx-choice'

const sizes4b = { layers: 36, hidden: 2560, ffn: 9728, heads: 32 }
const qwen4b = { ...sizes4b, name: 'Qwen3 4B' }
const other = { layers: 28, hidden: 1024, ffn: 3072, heads: 16, name: 'Small 0.6B' }
const forms: InstalledForms = {
  gguf: [
    { id: 'qwen3-4b', shape: qwen4b },
    { id: 'small', shape: other }
  ],
  mlx: [{ id: 'Qwen3-4B-4bit', shape: { ...sizes4b, name: 'Qwen3-4B-4bit' } }]
}

describe('a model installed as a GGUF and as an MLX folder', () => {
  it('is the same model when its layers and their sizes match, read from either file', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-shape-'))
    fs.writeFileSync(
      path.join(folder, 'config.json'),
      JSON.stringify({
        text_config: {
          num_hidden_layers: 36,
          hidden_size: 2560,
          intermediate_size: [9728, 9728],
          num_attention_heads: 32
        }
      })
    )
    const header = new Map<string, unknown>([
      ['general.architecture', 'qwen3'],
      ['general.name', 'Qwen3 4B'],
      ['qwen3.block_count', 36],
      ['qwen3.embedding_length', 2560],
      ['qwen3.feed_forward_length', 9728],
      ['qwen3.attention.head_count', 32]
    ])
    expect(mlxShape(folder)).toEqual({ ...sizes4b, name: path.basename(folder) })
    expect(ggufShape(header)).toEqual(qwen4b)
    header.delete('general.name')
    expect(ggufShape(header, 'Qwen3-4B-Q4_K_M.gguf')).toEqual({
      ...sizes4b,
      name: 'Qwen3-4B-Q4_K_M.gguf'
    })
  })

  it('pairs from either side, and not with a model of another size', () => {
    expect(twinOf('qwen3-4b', forms)).toEqual({ gguf: 'qwen3-4b', mlx: 'Qwen3-4B-4bit' })
    expect(twinOf('Qwen3-4B-4bit', forms)).toEqual({ gguf: 'qwen3-4b', mlx: 'Qwen3-4B-4bit' })
    expect(twinOf('small', forms)).toBeUndefined()
  })

  it('does not pair a base model with a fine-tune of it, which has every size alike', () => {
    const tuned: InstalledForms = {
      gguf: [{ id: 'qwen3-4b-abliterated', shape: { ...sizes4b, name: 'Qwen3 4B Abliterated' } }],
      mlx: [{ id: 'Qwen3-4B-4bit', shape: { ...sizes4b, name: 'Qwen3-4B-4bit' } }]
    }
    expect(twinOf('Qwen3-4B-4bit', tuned)).toBeUndefined()
    expect(twinOf('qwen3-4b-abliterated', tuned)).toBeUndefined()
    // The same model saved two ways still pairs, whatever its file calls the quantisation.
    const same: InstalledForms = {
      gguf: [{ id: 'q', shape: { ...sizes4b, name: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf' } }],
      mlx: [{ id: 'm', shape: { ...sizes4b, name: 'Qwen3-4B-Instruct-2507-8bit' } }]
    }
    expect(twinOf('m', same)).toEqual({ gguf: 'q', mlx: 'm' })
  })

  it('pairs a GGUF whose own name says Instruct with its MLX copy that does not', () => {
    // Qwen3-1.7B-Q8_0.gguf names itself "Qwen3 1.7B Instruct"; mlx-community's copy is Qwen3-1.7B-8bit.
    const named: InstalledForms = {
      gguf: [
        { id: 'local:Qwen3-1.7B-Q8_0.gguf', shape: { ...sizes4b, name: 'Qwen3 1.7B Instruct' } }
      ],
      mlx: [
        {
          id: 'Qwen3-1.7B-abliterated-8bit',
          shape: { ...sizes4b, name: 'Qwen3-1.7B-abliterated-8bit' }
        },
        { id: 'Qwen3-1.7B-8bit', shape: { ...sizes4b, name: 'Qwen3-1.7B-8bit' } }
      ]
    }
    expect(twinOf('local:Qwen3-1.7B-Q8_0.gguf', named)).toEqual({
      gguf: 'local:Qwen3-1.7B-Q8_0.gguf',
      mlx: 'Qwen3-1.7B-8bit'
    })
    expect(twinOf('Qwen3-1.7B-abliterated-8bit', named)).toBeUndefined()
  })
})

describe('the twins the catalog ships', () => {
  // The names the real files report: each GGUF's own general.name and file name (read from its header on
  // Hugging Face), its catalog name and repo, and the mlx-community folder of the same model. Several
  // general.names say nothing of the model, so the file or catalog name is the one that matches.
  const twins: { gguf: string[]; mlx: string[] }[] = [
    {
      gguf: [
        'Checkpoint_0002500',
        'K2-Horizon-7B-Q4_K_M.gguf',
        'K2 Horizon 7B',
        'K2-Horizon-7B-GGUF'
      ],
      mlx: ['K2-Horizon-7B-oQ6e']
    },
    {
      gguf: ['Qwen3 1.7B Instruct', 'Qwen3-1.7B-Q8_0.gguf'],
      mlx: ['Qwen3-1.7B-8bit', 'Qwen3-1.7B-4bit']
    },
    {
      gguf: ['Agents A1.5', 'Sage-A1.5-Q4_K_M.gguf', 'Sage A1.5 35B', 'Sage-A1.5-Q4_K_M-GGUF'],
      mlx: ['Sage-A1.5-OptiQ-4bit']
    },
    {
      gguf: [
        'LFM2.5-24B-A2B',
        'LFM2.5-24B-A2B-Q4_K_M.gguf',
        'LFM2.5 24B A2B',
        'LFM2.5-24B-A2B-GGUF'
      ],
      mlx: ['LFM2.5-24B-A2B-OptiQ-4bit']
    },
    {
      gguf: ['LFM3 1.7B', 'LFM3-1.7B-Q4_K_M.gguf', 'LFM3 1.7B', 'LFM3-1.7B-GGUF'],
      mlx: ['LFM3-1.7B-OptiQ-4bit']
    },
    {
      gguf: ['Flint INT4 Preview', 'flint-int4-q4_1.gguf', 'Flint 40B', 'flint-int4-gguf'],
      mlx: ['flint-OptiQ-4bit', 'flint-oQ4e', 'flint-oQ8e']
    },
    {
      gguf: ['Dense F32', 'Spark-X2.6-4B-Q4_K_M.gguf', 'Spark X2.6 4B', 'Spark-X2.6-4B-GGUF'],
      mlx: ['Spark-X2.6-4B-OptiQ-4bit']
    },
    {
      gguf: [
        'NVIDIA-Nemotron-3.5-Lightning-30B-A3B',
        'NVIDIA-Nemotron-3.5-Lightning-30B-A3B-Q4_0.gguf',
        'Nemotron 3.5 Lightning 30B',
        'NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF'
      ],
      mlx: [
        'NVIDIA-Nemotron-3.5-Lightning-30B-A3B-4bit',
        'NVIDIA-Nemotron-3.5-Lightning-30B-A3B-8bit',
        'NVIDIA-Nemotron-3.5-Lightning-30B-A3B-mxfp4'
      ]
    },
    {
      gguf: [
        'Qwen3.6-35B-A3B',
        'Qwen3.6-35B-A3B-UD-Q4_K_M.gguf',
        'Qwen 3.6 35B A3B',
        'Qwen3.6-35B-A3B-GGUF'
      ],
      mlx: [
        'Qwen3.6-35B-A3B-4bit',
        'Qwen3.6-35B-A3B-8bit',
        'Qwen3.6-35B-A3B-4bit-DWQ',
        'Qwen3.6-35B-A3B-nvfp4',
        'Qwen3.6-35B-A3B-4.4bit-msq'
      ]
    }
  ]
  const ggufOf = ([name, ...aliases]: string[]): ModelShape => ({ ...sizes4b, name, aliases })
  const mlxOf = (name: string): ModelShape => ({ ...sizes4b, name })

  for (const { gguf, mlx } of twins)
    for (const folder of mlx)
      it(`pairs ${gguf[1]} with ${folder}`, () => {
        expect(sameModel(ggufOf(gguf), mlxOf(folder))).toBe(true)
        expect(
          twinOf(folder, {
            gguf: [{ id: 'g', shape: ggufOf(gguf) }],
            mlx: [{ id: folder, shape: mlxOf(folder) }]
          })
        ).toEqual({ gguf: 'g', mlx: folder })
      })

  // Same sizes, another model: a fine-tune, another release, a base model and its Instruct.
  const apart: { gguf: string[]; mlx: string }[] = [
    {
      gguf: ['Qwen3.6-35B-A3B', 'Qwen3.6-35B-A3B-UD-Q4_K_M.gguf'],
      mlx: 'Huihui-Qwen3.6-35B-A3B-abliterated-4.4bit-msq'
    },
    { gguf: ['Qwen3 1.7B Instruct', 'Qwen3-1.7B-Q8_0.gguf'], mlx: 'Qwen3-1.7B-abliterated-8bit' },
    { gguf: ['LFM2.5-24B-A2B', 'LFM2.5-24B-A2B-Q4_K_M.gguf'], mlx: 'LFM2.5-24B-A2B-Preview-4bit' },
    { gguf: ['Checkpoint_0002500', 'K2-Horizon-7B-Q4_K_M.gguf'], mlx: 'K2-Horizon-7B-Uno-oQ6e' },
    { gguf: ['Qwen2.5 7B Base', 'Qwen2.5-7B-Q4_K_M.gguf'], mlx: 'Qwen2.5-7B-Instruct-4bit' },
    {
      gguf: ['Qwen2.5 7B Instruct', 'Qwen2.5-7B-Instruct-Q4_K_M.gguf'],
      mlx: 'Qwen2.5-7B-Base-4bit'
    },
    // A base GGUF that never says "Base" is still not the Instruct model.
    { gguf: ['Qwen2.5 7B', 'Qwen2.5-7B-Q4_K_M.gguf'], mlx: 'Qwen2.5-7B-Instruct-4bit' }
  ]
  for (const { gguf, mlx } of apart)
    it(`keeps ${gguf[0]} apart from ${mlx}`, () => {
      expect(sameModel(ggufOf(gguf), mlxOf(mlx))).toBe(false)
    })

  it('still pairs an Instruct GGUF with its Instruct MLX copy', () => {
    expect(sameModel(ggufOf(['Qwen2.5 7B Instruct']), mlxOf('Qwen2.5-7B-Instruct-4bit'))).toBe(true)
    expect(sameModel(ggufOf(['Gemma 3 4b It']), mlxOf('gemma-3-4b-it-4bit'))).toBe(true)
  })
})

describe('which engine runs it', () => {
  const run = (right: boolean[], turnSeconds: number): EngineMeasure => ({
    right,
    turnSeconds,
    replyTokens: 200
  })

  it('is MLX only when the full answer comes at least 5% sooner with the same answers right', () => {
    expect(mlxWins(run([true, true, true], 9), run([true, true, true], 10))).toBe(true)
    expect(mlxWins(run([true, false, true], 6), run([true, true, true], 10))).toBe(false)
    // A tie, or less than 5% sooner, stays with llama.cpp.
    expect(mlxWins(run([true, true, true], 9.8), run([true, true, true], 10))).toBe(false)
  })

  it('stays llama.cpp until both engines were measured, then keeps what the measure found', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-choices-')), 'choices.json')
    const asked: string[] = []
    const choices = new MlxChoices(file, async (engine, model) => {
      asked.push(`${engine}:${model}`)
      return engine === 'mlx' ? run([true, true, true], 7) : run([true, true, true], 10)
    })
    expect(choices.choice('qwen3-4b', forms)).toMatchObject({ use: 'llamacpp' })
    await choices.run('qwen3-4b|Qwen3-4B-4bit', { gguf: 'qwen3-4b', mlx: 'Qwen3-4B-4bit' })
    expect(asked).toContain('llamacpp:qwen3-4b')
    expect(asked).toContain('mlx:Qwen3-4B-4bit')
    expect(choices.choice('qwen3-4b', forms)).toMatchObject({
      use: 'mlx',
      measured: { mlx: { turnSeconds: 7 }, llamacpp: { turnSeconds: 10 } }
    })
  })

  it('tries again later when a measure could not run', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-choices-')), 'choices.json')
    const choices = new MlxChoices(file, async () => {
      throw new Error('qwen3-4b is not the loaded chat model.')
    })
    expect(
      await choices.run('qwen3-4b|Qwen3-4B-4bit', { gguf: 'qwen3-4b', mlx: 'Qwen3-4B-4bit' })
    ).toBeUndefined()
    expect(fs.existsSync(file)).toBe(false)
    expect(choices.choice('qwen3-4b', forms)).toMatchObject({ use: 'llamacpp' })
  })
})

describe('a model MLX cannot run here', () => {
  const pair = { gguf: 'qwen3-4b', mlx: 'Qwen3-4B-4bit' }
  const key = 'qwen3-4b|Qwen3-4B-4bit'
  const good: EngineMeasure = { right: [true, true, true], turnSeconds: 10, replyTokens: 200 }
  const choicesFile = (): string =>
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-choices-')), 'choices.json')

  /** An installed mlx-lm as it lies on disk: its model files, its remapping table, its version folder. */
  function mlxLmOnDisk(): string {
    const site = fs.mkdtempSync(path.join(os.tmpdir(), 'site-packages-'))
    const lm = path.join(site, 'mlx_lm')
    fs.mkdirSync(path.join(lm, 'models'), { recursive: true })
    for (const kind of ['qwen3', 'llama', 'lfm2'])
      fs.writeFileSync(path.join(lm, 'models', `${kind}.py`), '')
    fs.writeFileSync(path.join(lm, 'utils.py'), 'MODEL_REMAPPING = {\n    "mistral": "llama",\n}\n')
    fs.mkdirSync(path.join(site, 'mlx_lm-0.32.2.dist-info'))
    return lm
  }
  function mlxFolder(kind: string): string {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-model-'))
    fs.writeFileSync(path.join(folder, 'config.json'), JSON.stringify({ model_type: kind }))
    return folder
  }

  it('reads from the files alone which model kinds the installed mlx-lm lacks', () => {
    const lm = mlxLmOnDisk()
    expect(mlxLmLacks(mlxFolder('k2_horizon'), lm)).toBe('mlx-lm 0.32.2 has no k2_horizon')
    expect(mlxLmLacks(mlxFolder('lfm3'), lm)).toBe('mlx-lm 0.32.2 has no lfm3')
    expect(mlxLmLacks(mlxFolder('qwen3'), lm)).toBeUndefined()
    // A kind mlx-lm runs on another kind's code.
    expect(mlxLmLacks(mlxFolder('mistral'), lm)).toBeUndefined()
    // Nothing to read on one side: the measure decides.
    expect(mlxLmLacks(mlxFolder('k2_horizon'), undefined)).toBeUndefined()
    expect(mlxLmLacks(fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-model-')), lm)).toBeUndefined()
  })

  it('keeps an unsupported kind as llama.cpp with its reason, without loading either engine', async () => {
    const lm = mlxLmOnDisk()
    const folder = mlxFolder('k2_horizon')
    const asked: string[] = []
    const choices = new MlxChoices(
      choicesFile(),
      async (engine, model) => {
        asked.push(`${engine}:${model}`)
        return good
      },
      () => mlxLmLacks(folder, lm)
    )
    const kept = await choices.run(key, pair)
    expect(asked).toEqual([])
    expect(kept).toMatchObject({
      use: 'llamacpp',
      failed: { reason: 'mlx-lm 0.32.2 has no k2_horizon' }
    })
    expect(choices.choice('qwen3-4b', forms)).toMatchObject({
      use: 'llamacpp',
      failed: { reason: 'mlx-lm 0.32.2 has no k2_horizon' }
    })
  })

  it('keeps an MLX engine failure as llama.cpp, and never measures or loads the MLX copy again', async () => {
    const asked: string[] = []
    const choices = new MlxChoices(choicesFile(), async (engine, model) => {
      asked.push(`${engine}:${model}`)
      if (engine === 'mlx') throw new Error('generation thread died')
      return good
    })
    choices.replied('qwen3-4b', forms)
    await vi.waitFor(() =>
      expect(choices.choice('qwen3-4b', forms)).toMatchObject({
        use: 'llamacpp',
        failed: { reason: 'MLX could not run Qwen3-4B-4bit: generation thread died' }
      })
    )
    choices.replied('qwen3-4b', forms)
    choices.replied('qwen3-4b', forms)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked).toEqual(['llamacpp:qwen3-4b', 'mlx:Qwen3-4B-4bit'])
  })

  it('keeps nothing when the engine was only not up yet, and tries once more after a later reply', async () => {
    const file = choicesFile()
    const asked: string[] = []
    const choices = new MlxChoices(file, async (engine, model) => {
      asked.push(`${engine}:${model}`)
      if (engine === 'mlx') throw new TypeError('fetch failed')
      return good
    })
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))
    choices.replied('qwen3-4b', forms)
    await settle()
    expect(fs.existsSync(file)).toBe(false)
    choices.replied('qwen3-4b', forms)
    await settle()
    choices.replied('qwen3-4b', forms)
    await settle()
    expect(asked.filter((step) => step.startsWith('mlx:'))).toHaveLength(2)
    expect(choices.choice('qwen3-4b', forms)).toEqual({ ...pair, use: 'llamacpp' })
  })

  it('measures only after a reply, never as the request is routed', async () => {
    const asked: string[] = []
    const choices = new MlxChoices(choicesFile(), async (engine, model) => {
      asked.push(`${engine}:${model}`)
      return good
    })
    expect(choices.choice('qwen3-4b', forms)).toEqual({ ...pair, use: 'llamacpp' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked).toEqual([])
  })
})
