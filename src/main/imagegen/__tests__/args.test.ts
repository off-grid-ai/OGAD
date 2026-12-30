import { describe, it, expect } from 'vitest'
import { buildCoreMLArgs } from '../args'

// A helper: value that follows a flag in the argv (or undefined if the flag is absent).
function flagVal(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined
}

describe('buildCoreMLArgs', () => {
  it('builds the ANE helper flag vector with the default 16 steps', () => {
    const args = buildCoreMLArgs({
      model: '/m/coreml',
      prompt: 'a cat',
      outPath: '/o.png',
      seed: 42
    })
    expect(flagVal(args, '--model')).toBe('/m/coreml')
    expect(flagVal(args, '--prompt')).toBe('a cat')
    expect(flagVal(args, '--output')).toBe('/o.png')
    expect(flagVal(args, '--steps')).toBe('16')
    expect(flagVal(args, '--seed')).toBe('42')
    expect(args).not.toContain('--negative')
  })
  it('honours an explicit step count and adds --negative only when non-empty', () => {
    const args = buildCoreMLArgs({
      model: 'm',
      prompt: 'p',
      outPath: 'o',
      seed: 1,
      steps: 8,
      negativePrompt: '  ugly  '
    })
    expect(flagVal(args, '--steps')).toBe('8')
    expect(flagVal(args, '--negative')).toBe('ugly') // trimmed
  })
  it('omits --negative for a whitespace-only negative prompt (edge)', () => {
    const args = buildCoreMLArgs({
      model: 'm',
      prompt: 'p',
      outPath: 'o',
      seed: 1,
      negativePrompt: '   '
    })
    expect(args).not.toContain('--negative')
  })
})
