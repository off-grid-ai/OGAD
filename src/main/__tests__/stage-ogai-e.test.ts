import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import stageOgaiE, { requireEngines, stageEngines } from '../../../scripts/stage-ogai-e.mjs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

/** An engine pack as OGAI-E unpacks it: programs, their library links, and models beside them. */
function unpackedPack(): { from: string; to: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ogad-stage-ogai-'))
  roots.push(root)
  const from = path.join(root, 'engine')
  fs.mkdirSync(path.join(from, 'bin', 'llama'), { recursive: true })
  fs.mkdirSync(path.join(from, 'models'))
  fs.writeFileSync(path.join(from, 'lemond'), 'program', { mode: 0o755 })
  fs.writeFileSync(path.join(from, 'bin', 'llama', 'libggml.so.0'), 'library')
  fs.symlinkSync('libggml.so.0', path.join(from, 'bin', 'llama', 'libggml.so'))
  fs.writeFileSync(path.join(from, 'models', 'search.gguf'), 'weights')
  fs.writeFileSync(
    path.join(from, 'engine.json'),
    JSON.stringify({ backend: 'vulkan', models: [{ id: 'search', files: ['search.gguf'] }] })
  )
  return { from, to: path.join(root, 'ogai-e') }
}

describe('engines staged for an installer', () => {
  it('carries every program and names no model it leaves out', () => {
    const { from, to } = unpackedPack()
    stageEngines(from, to, 'b13740-ogai1')
    expect(fs.readFileSync(path.join(to, 'lemond'), 'utf8')).toBe('program')
    expect(fs.readlinkSync(path.join(to, 'bin', 'llama', 'libggml.so'))).toBe('libggml.so.0')
    expect(fs.existsSync(path.join(to, 'models'))).toBe(false)
    expect(JSON.parse(fs.readFileSync(path.join(to, 'engine.json'), 'utf8'))).toEqual({
      backend: 'vulkan',
      version: 'b13740-ogai1',
      models: []
    })
  })

  it('stops the build of a system we ship when it has no engines', async () => {
    const linux = { electronPlatformName: 'linux', arch: 1 }
    await expect(stageOgaiE(linux, { schemaVersion: 1, packs: {} })).rejects.toThrow('linux-x64')
  })

  it('looks for processor-only engines for an Intel Mac, never the Apple silicon ones', async () => {
    const intel = { electronPlatformName: 'darwin', arch: 1 }
    const appleOnly = { schemaVersion: 1, packs: { 'darwin-arm64-metal': {} } }
    await expect(stageOgaiE(intel, appleOnly)).rejects.toThrow('darwin-x64-cpu')
  })

  it('stops the build when a pack lacks an engine the app relies on, and takes an Intel Mac pack', () => {
    const { from } = unpackedPack()
    const bin = path.join(from, 'bin')
    fs.rmSync(bin, { recursive: true })
    const add = (...names: string[]): void =>
      names.forEach((name) => fs.mkdirSync(path.join(bin, name), { recursive: true }))
    add('llama-cpu', 'sd-cpu', 'whisper-cpu', 'ort-server', 'espeak-ng', 'speaker-diarize')
    expect(() => requireEngines(from)).toThrow('lacks sherpa-onnx.')
    add('sherpa-onnx')
    expect(() => requireEngines(from)).not.toThrow()
    // Windows: LiteRT needs the DirectX compiler in its own folder, not only in ort-server's.
    add('litert-server')
    const put = (...files: string[]): void =>
      files.forEach((file) => fs.writeFileSync(path.join(bin, file), ''))
    put('litert-server/litert-server.exe', 'ort-server/dxcompiler.dll', 'ort-server/dxil.dll')
    expect(() => requireEngines(from)).toThrow(
      'lacks litert-server/dxcompiler.dll, litert-server/dxil.dll.'
    )
    put('litert-server/dxcompiler.dll', 'litert-server/dxil.dll')
    expect(() => requireEngines(from)).not.toThrow()
  })

  it('leaves nothing of an earlier build behind', () => {
    const { from, to } = unpackedPack()
    fs.mkdirSync(to)
    fs.writeFileSync(path.join(to, 'lemond.exe'), 'another platform')
    stageEngines(from, to, 'b13740-ogai1')
    expect(fs.existsSync(path.join(to, 'lemond.exe'))).toBe(false)
  })
})
