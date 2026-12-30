import { describe, expect, it } from 'vitest'
import type { EngineVersion } from '../../../../shared/engine-model-id'
import { modelFileGuidance } from '../model-summary'
import { modelSizes, sizeGroups } from '../model-sizes'

const file = (
  quant: string,
  gb: number
): { fileName: string; quant: string; sizeBytes: number } => ({
  fileName: `Demo-9B-${quant}.gguf`,
  quant,
  sizeBytes: gb * 1e9
})
const files = [
  file('Q3_K_S', 4),
  file('Q4_K_M', 6),
  file('Q6_K', 8),
  file('Q8_0', 10),
  file('F16', 60)
]
const version = (
  format: 'mlx' | 'litert',
  quant: string,
  gb: number,
  recommended = false
): EngineVersion => ({
  id: `${format}:org/demo-${quant}`,
  format,
  org: 'org',
  name: 'Demo 9B',
  quant,
  sizeBytes: gb * 1e9,
  recommended
})
const page = (ramGb: number | null, versions: EngineVersion[] = [], list = files): string[][] =>
  sizeGroups(modelSizes(list, modelFileGuidance(list, ramGb), versions, ramGb)).map(
    ({ engine, choices, rest }) => [
      engine,
      ...choices.map(({ word, item }) => `${word}: ${item.bits}`),
      ...rest.map((size) => `rest: ${size.bits}`)
    ]
  )

describe("a model's sizes, grouped by engine", () => {
  it('names the sizes this computer runs in three words and keeps the others behind them', () => {
    expect(page(32)).toEqual([
      [
        'llama',
        'Small: 3-bit',
        'Recommended: 4-bit',
        'Higher quality: 8-bit',
        'rest: 6-bit',
        'rest: 16-bit'
      ]
    ])
  })

  it('counts the file that reads images in what a size downloads', () => {
    const list = files.map((each) => ({ ...each, mmproj: { sizeBytes: 1e9 } }))
    const small = modelSizes(list, modelFileGuidance(list, 32), [], 32)[0]!
    expect(small.sizeBytes).toBe(5e9)
  })

  it('gives each engine its own sizes, in the same words', () => {
    const versions = [
      version('mlx', '8-bit', 10),
      version('mlx', '4-bit', 5, true),
      version('litert', 'INT8', 9)
    ]
    expect(page(32, versions).map((row) => row.slice(0, 3))).toEqual([
      ['litert', 'Recommended: 8-bit'],
      ['mlx', 'Recommended: 4-bit', 'Higher quality: 8-bit'],
      ['llama', 'Small: 3-bit', 'Recommended: 4-bit']
    ])
  })

  it('recommends nothing when memory is unknown or every size is too big', () => {
    expect(page(null)[0]!.filter((row) => row.startsWith('Rec'))).toEqual([])
    expect(page(8, [version('mlx', '4-bit', 40, true)], [file('Q4_K_M', 40)])).toEqual([
      ['mlx', 'rest: 4-bit'],
      ['llama', 'rest: 4-bit']
    ])
  })
})
