import path from 'path'
import { describe, expect, it } from 'vitest'
import { ogaiEPackDir, ogaiEServerPath, type OgaiEFs } from '../ogai-e'

const memFs = (files: Record<string, string>): OgaiEFs => ({
  existsSync: (p: string) => p in files,
  readFileSync: (p: string) => {
    if (!(p in files)) throw new Error(`ENOENT ${p}`)
    return files[p] as string
  }
})
const pack = path.join('/models', 'qwen4-pack')
const manifest = JSON.stringify({ engine: 'nord-r13', files: { trunk: 'trunk-slim.gguf' } })

describe('ogaiEPackDir', () => {
  it('finds the pack folder from any model file inside it', () => {
    const fsys = memFs({ [path.join(pack, 'manifest.json')]: manifest })
    expect(ogaiEPackDir(path.join(pack, 'trunk-slim.gguf'), fsys)).toBe(pack)
  })
  it('ignores ordinary GGUF folders and manifests that name no engine', () => {
    expect(ogaiEPackDir(path.join('/models', 'llama.gguf'), memFs({}))).toBeNull()
    const other = memFs({ [path.join(pack, 'manifest.json')]: JSON.stringify({ name: 'x' }) })
    expect(ogaiEPackDir(path.join(pack, 'trunk-slim.gguf'), other)).toBeNull()
    const broken = memFs({ [path.join(pack, 'manifest.json')]: '{not json' })
    expect(ogaiEPackDir(path.join(pack, 'trunk-slim.gguf'), broken)).toBeNull()
  })
  it('returns null for an empty model path', () => {
    expect(ogaiEPackDir('', memFs({}))).toBeNull()
  })
})

describe('ogaiEServerPath', () => {
  const exe = (n: string): string => n
  it('takes the first engine root that has the OGAI-E server', () => {
    const want = path.join('/b', 'ogai-e', 'nordchat')
    expect(
      ogaiEServerPath(
        ['/a', '/b', '/c'],
        exe,
        memFs({ [want]: '', [path.join('/c', 'ogai-e', 'nordchat')]: '' })
      )
    ).toBe(want)
  })
  it('applies the platform executable name', () => {
    const want = path.join('/a', 'ogai-e', 'nordchat.exe')
    expect(ogaiEServerPath(['/a'], (n) => `${n}.exe`, memFs({ [want]: '' }))).toBe(want)
  })
  it('returns null when no root has it', () => {
    expect(ogaiEServerPath(['/a'], exe, memFs({}))).toBeNull()
  })
})
