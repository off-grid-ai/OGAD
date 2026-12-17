import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The product is "Off Grid AI" on every screen: never "Off Grid Notes", "Off Grid Vault" and so on.
const ROOTS = [join(__dirname, '..'), join(__dirname, '../../../../pro/renderer')]
const WRONG = /['"`>][^'"`<\n]*\bOff Grid (?!AI\b)[A-Z][a-z]+/i

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = join(dir, name)
    if (name === '__tests__' || name === 'node_modules') return []
    if (statSync(file).isDirectory()) return sources(file)
    return /\.(tsx|ts)$/.test(name) && !/\.test\./.test(name) ? [file] : []
  })
}

describe('brand name on screen', () => {
  it('every string says Off Grid AI', () => {
    const wrong = ROOTS.flatMap(sources).flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({ line: line.trim(), at: `${file}:${i + 1}` }))
        .filter(({ line }) => !/^(\/\/|\/\*|\*)/.test(line) && WRONG.test(line))
        .map(({ at, line }) => `${at} ${line}`)
    )
    expect(wrong).toEqual([])
  })
})
