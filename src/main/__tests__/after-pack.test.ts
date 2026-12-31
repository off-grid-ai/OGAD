import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import afterPack from '../../../scripts/after-pack.mjs'
import { packagedResourcesDir, packageTarget } from '../../../scripts/package-target.mjs'
import { thinMacUniversalBinaries } from '../../../scripts/thin-mac-binaries.mjs'

// electron-builder's afterPack hook, run on a packaged tree in a temp folder. Every file here is
// a plain file, so no step needs lipo: these run on the Linux CI runner too.
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

interface PackContext {
  appOutDir: string
  electronPlatformName: string
  arch: number
  packager: { appInfo: { productFilename: string } }
}

function packContext(electronPlatformName: string, arch: number): PackContext {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ogad-after-pack-'))
  roots.push(root)
  return {
    appOutDir: root,
    electronPlatformName,
    arch,
    packager: { appInfo: { productFilename: 'Off Grid AI Desktop' } }
  }
}

/** A file that starts with a universal Mach-O header: the fat magic and a slice count. */
function fatHeader(file: string): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(0xcafebabe, 0)
  header.writeUInt32BE(2, 4)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, header)
  return header
}

/** A file that starts with a single-chip Mach-O header. */
function machO(file: string, cpuType: number): void {
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf, 0)
  header.writeUInt32LE(cpuType, 4)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, header)
}
const ARM64 = 0x0100000c
const X86_64 = 0x01000007

describe('packaged app afterPack', () => {
  it('stops the Intel build when a program inside is for Apple silicon only', async () => {
    const context = packContext('darwin', 1)
    const resources = packagedResourcesDir(context)
    machO(path.join(resources, 'bin', 'ffmpeg'), X86_64)
    machO(path.join(resources, 'bin', 'meeting-recorder'), ARM64)
    machO(path.join(resources, 'bin', 'text-extractor'), ARM64)

    await expect(afterPack(context)).rejects.toThrow(
      `Not built for x86_64: ${path.join('bin', 'meeting-recorder')} (arm64), ${path.join('bin', 'text-extractor')} (arm64)`
    )
  })

  it('packs the Intel app when every program is for Intel, whatever npm packages carry', async () => {
    const context = packContext('darwin', 1)
    const resources = packagedResourcesDir(context)
    machO(path.join(resources, 'bin', 'meeting-recorder'), X86_64)
    machO(
      path.join(resources, 'app.asar.unpacked/node_modules/pkg/prebuilds/darwin-arm64/a.node'),
      ARM64
    )

    await expect(afterPack(context)).resolves.toBeUndefined()
  })

  // macOS swaps an update in only when it can clear the download mark from every file inside.
  // Beta 220 shipped read-only licence texts, so its update was refused and the old app came back.
  it.skipIf(process.platform === 'win32')(
    'makes read-only files in a Mac app writable, so the update can be swapped in',
    async () => {
      const context = packContext('darwin', 3)
      const engine = path.join(packagedResourcesDir(context), 'ogai-e', 'bin', 'server')
      const licence = path.join(engine, 'licenses', 'Jinja.txt')
      const program = path.join(engine, 'run.sh')
      fs.mkdirSync(path.dirname(licence), { recursive: true })
      fs.writeFileSync(licence, 'MIT\n', { mode: 0o444 })
      fs.writeFileSync(program, '#!/bin/sh\n')
      fs.chmodSync(program, 0o555)

      await afterPack(context)

      expect(fs.statSync(licence).mode & 0o777).toBe(0o644)
      expect(fs.statSync(program).mode & 0o777).toBe(0o755)
      expect(fs.readFileSync(licence, 'utf8')).toBe('MIT\n')
    }
  )

  it('leaves files that are not Mach-O alone in a Mac app', async () => {
    const context = packContext('darwin', 3)
    const resources = packagedResourcesDir(context)
    // A Java class file shares the fat magic; its second word is a class version, not a count.
    const classFile = path.join(resources, 'bin', 'Example.class')
    fs.mkdirSync(path.dirname(classFile), { recursive: true })
    fs.writeFileSync(classFile, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]))
    const tiny = path.join(resources, 'bin', 'version.txt')
    fs.writeFileSync(tiny, '1\n')

    await afterPack(context)

    expect(fs.readFileSync(classFile)).toHaveLength(8)
    expect(fs.readFileSync(tiny, 'utf8')).toBe('1\n')
  })

  it('never thins the files of a Linux app', async () => {
    const context = packContext('linux', 1)
    const universal = path.join(packagedResourcesDir(context), 'bin', 'engine')
    const header = fatHeader(universal)

    await afterPack(context)

    expect(fs.readFileSync(universal)).toEqual(header)
  })

  it("names the target the way Node does, and stops at a chip it doesn't know", () => {
    expect(packageTarget({ electronPlatformName: 'darwin', arch: 3 })).toEqual({
      platform: 'darwin',
      arch: 'arm64'
    })
    expect(packageTarget({ electronPlatformName: 'win32', arch: 1 })).toEqual({
      platform: 'win32',
      arch: 'x64'
    })
    expect(() => packageTarget({ electronPlatformName: 'linux', arch: 9 })).toThrow('9')
  })

  it('keeps every slice of a universal Mac build', () => {
    const context = packContext('darwin', 4)
    const universal = path.join(packagedResourcesDir(context), 'bin', 'engine')
    const header = fatHeader(universal)

    expect(thinMacUniversalBinaries(context)).toEqual([])
    expect(fs.readFileSync(universal)).toEqual(header)
  })
})
