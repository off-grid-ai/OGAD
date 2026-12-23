import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { runsOnThisOs } from '../runtime-availability'

// Real files with each OS's executable header: a checkout can hold another OS's build.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-runs-on-os-'))
const file = (name: string, bytes: number[] | string): string => {
  const target = path.join(dir, name)
  fs.writeFileSync(target, typeof bytes === 'string' ? bytes : Buffer.from(bytes))
  return target
}
const elf = file('elf', [0x7f, 0x45, 0x4c, 0x46, 0x02])
const machO = file('macho', [0xcf, 0xfa, 0xed, 0xfe, 0x07])
const universal = file('universal', [0xca, 0xfe, 0xba, 0xbe, 0x00])
const windows = file('windows', [0x4d, 0x5a, 0x90, 0x00])
const script = file('script', '#!/usr/bin/env node\n')
const tooShort = file('short', [0x7f])

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('runsOnThisOs', () => {
  it('on Linux runs an ELF build or a script, never a Mac or Windows build', () => {
    expect(runsOnThisOs(elf, 'linux')).toBe(true)
    expect(runsOnThisOs(script, 'linux')).toBe(true)
    expect(runsOnThisOs(machO, 'linux')).toBe(false)
    expect(runsOnThisOs(windows, 'linux')).toBe(false)
  })

  it('on the Mac runs a Mach-O or universal build or a script, never a Linux build', () => {
    expect(runsOnThisOs(machO, 'darwin')).toBe(true)
    expect(runsOnThisOs(universal, 'darwin')).toBe(true)
    expect(runsOnThisOs(script, 'darwin')).toBe(true)
    expect(runsOnThisOs(elf, 'darwin')).toBe(false)
  })

  it('on Windows runs only a Windows build', () => {
    expect(runsOnThisOs(windows, 'win32')).toBe(true)
    expect(runsOnThisOs(script, 'win32')).toBe(false)
    expect(runsOnThisOs(elf, 'win32')).toBe(false)
  })

  it('a missing or truncated file runs nowhere', () => {
    expect(runsOnThisOs(path.join(dir, 'missing'), 'linux')).toBe(false)
    expect(runsOnThisOs(tooShort, 'linux')).toBe(false)
  })
})
