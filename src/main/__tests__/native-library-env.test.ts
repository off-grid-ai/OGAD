import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { nativeLibraryEnv } from '../native-library-env'

describe('nativeLibraryEnv', () => {
  it('uses the macOS loader path only on macOS', () => {
    expect(nativeLibraryEnv('darwin', '/app/bin')).toEqual({ DYLD_LIBRARY_PATH: '/app/bin' })
  })

  it('uses the Linux loader path and keeps an existing search path', () => {
    expect(nativeLibraryEnv('linux', '/app/bin')).toEqual({
      __GL_SHADER_DISK_CACHE_SIZE: '4294967296',
      LD_LIBRARY_PATH: '/app/bin'
    })
    expect(nativeLibraryEnv('linux', '/app/bin', { LD_LIBRARY_PATH: '/usr/local/lib' })).toEqual({
      __GL_SHADER_DISK_CACHE_SIZE: '4294967296',
      LD_LIBRARY_PATH: '/app/bin:/usr/local/lib'
    })
  })

  it('keeps our compiled GPU programs in our own folder, unless the user chose one', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'gpu-cache-'))
    const folder = (env: Record<string, string>): string | undefined =>
      nativeLibraryEnv('linux', '/app/bin', env).__GL_SHADER_DISK_CACHE_PATH
    try {
      const own = path.join(home, '.cache', 'off-grid-ai', 'gpu')
      expect(folder({ HOME: home })).toBe(own)
      expect(existsSync(own)).toBe(true)
      expect(folder({ HOME: home, XDG_CACHE_HOME: path.join(home, 'x') })).toBe(
        path.join(home, 'x', 'off-grid-ai', 'gpu')
      )
      expect(folder({ HOME: home, __GL_SHADER_DISK_CACHE_PATH: '/mine' })).toBeUndefined()
      // A folder that can't be made falls back to the driver's own.
      writeFileSync(path.join(home, 'file'), '')
      expect(folder({ XDG_CACHE_HOME: path.join(home, 'file') })).toBeUndefined()
    } finally {
      rmSync(home, { recursive: true })
    }
  })

  it('uses the Windows executable path only on Windows', () => {
    expect(nativeLibraryEnv('win32', 'C:\\app\\bin', { PATH: 'C:\\Windows' })).toEqual({
      GGML_VK_DISABLE_BFLOAT16: '1',
      PATH: 'C:\\app\\bin;C:\\Windows'
    })
  })
})
