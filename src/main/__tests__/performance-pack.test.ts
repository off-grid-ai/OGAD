// Where this app keeps the NVIDIA pack, and how the rest of it learns where that is. Everything else is OGAI-E's.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const realPlatform = process.platform
let root: string

/** A pack installed in `folder`. */
function installed(...folder: string[]): string {
  const pack = path.join(root, ...folder, 'performance-packs', 'cuda-v1-0123456789ab')
  fs.mkdirSync(path.join(pack, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(pack, 'verified.sha256'), 'x')
  return path.join(pack, 'bin')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'performance-pack-'))
  vi.stubEnv('OFFGRID_PERFORMANCE_PACK_BIN', undefined)
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform })
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

/** The app starts on `platform`, and uses the pack it finds. */
async function start(platform: NodeJS.Platform): Promise<string | null> {
  vi.resetModules()
  Object.defineProperty(process, 'platform', { value: platform })
  const { configureRuntime } = await import('../runtime-env')
  configureRuntime({ dataDir: path.join(root, 'profile'), resourceDirs: [] })
  const { performancePack } = await import('../performance-pack')
  performancePack.activate()
  return performancePack.bin
}

it('finds the pack in the profile, and engines are looked for in it', async () => {
  const bin = installed('profile')
  expect(await start('linux')).toBe(bin)
  expect((await import('../runtime-env')).binRoots()).toContain(bin)
})

it('on Windows looks under Local AppData first, and still finds one in the profile', async () => {
  vi.stubEnv('LOCALAPPDATA', path.join(root, 'local'))
  const older = installed('profile')
  expect(await start('win32')).toBe(older)
  const local = installed('local', 'Off Grid AI Desktop')
  expect(await start('win32')).toBe(local)
})
