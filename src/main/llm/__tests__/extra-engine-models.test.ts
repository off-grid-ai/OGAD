import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { extraEngineModels } from '../extra-engine-models'

let folder: string
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-extra-models-'))
})
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }))

it('finds models by what is in the models folder, and names the engine that runs each', () => {
  fs.writeFileSync(path.join(folder, 'small.litertlm'), '')
  fs.writeFileSync(path.join(folder, 'chat.gguf'), '')
  fs.mkdirSync(path.join(folder, 'on-the-neural-engine'))
  fs.writeFileSync(path.join(folder, 'on-the-neural-engine', 'meta.yaml'), '')
  fs.mkdirSync(path.join(folder, 'pictures'))
  expect(extraEngineModels(folder).map(({ id, recipe }) => [id, recipe])).toEqual(
    expect.arrayContaining([
      ['small.litertlm', 'litert'],
      ['on-the-neural-engine', 'anemll']
    ])
  )
  expect(extraEngineModels(folder)).toHaveLength(2)
  expect(extraEngineModels(path.join(folder, 'missing'))).toEqual([])
})

it('takes a folder for an MLX model only when MLX saved it', () => {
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
  expect(extraEngineModels(folder)).toEqual([
    { id: 'qwen-4bit', path: path.join(folder, 'qwen-4bit'), recipe: 'mlx' }
  ])
})
