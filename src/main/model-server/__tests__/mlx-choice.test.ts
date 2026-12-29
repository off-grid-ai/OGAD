import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ggufShape,
  MlxChoices,
  mlxShape,
  mlxWins,
  twinOf,
  type EngineMeasure,
  type InstalledForms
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
