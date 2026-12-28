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

const qwen4b = { layers: 36, hidden: 2560, ffn: 9728, heads: 32 }
const other = { layers: 28, hidden: 1024, ffn: 3072, heads: 16 }
const forms: InstalledForms = {
  gguf: [
    { id: 'qwen3-4b', shape: qwen4b },
    { id: 'small', shape: other }
  ],
  mlx: [{ id: 'Qwen3-4B-4bit', shape: qwen4b }]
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
      ['qwen3.block_count', 36],
      ['qwen3.embedding_length', 2560],
      ['qwen3.feed_forward_length', 9728],
      ['qwen3.attention.head_count', 32]
    ])
    expect(mlxShape(folder)).toEqual(qwen4b)
    expect(ggufShape(header)).toEqual(qwen4b)
  })

  it('pairs from either side, and not with a model of another size', () => {
    expect(twinOf('qwen3-4b', forms)).toEqual({ gguf: 'qwen3-4b', mlx: 'Qwen3-4B-4bit' })
    expect(twinOf('Qwen3-4B-4bit', forms)).toEqual({ gguf: 'qwen3-4b', mlx: 'Qwen3-4B-4bit' })
    expect(twinOf('small', forms)).toBeUndefined()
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
