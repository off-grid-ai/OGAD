/**
 * A Windows engine from the store that came without the Microsoft Visual C++ runtime gets the
 * runtime the app ships, so Windows does not stop it at once (0xC0000135). Real folders, no fakes.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { supplyVcRuntime } from '../engine-updates'

let root: string
let runtime: string
let staging: string

const RUNTIME_DLLS = ['MSVCP140.dll', 'MSVCP140_1.dll', 'VCRUNTIME140.dll', 'VCRUNTIME140_1.dll', 'VCOMP140.dll']

function put(file: string, body = 'x'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-vc-runtime-'))
  runtime = path.join(root, 'app-bin', 'llama')
  staging = path.join(root, '.staging-win32-llama-cuda-b13718')
  for (const name of RUNTIME_DLLS) put(path.join(runtime, name), `runtime ${name}`)
  // Not part of the runtime: must stay behind.
  put(path.join(runtime, 'llama.dll'))
  put(path.join(runtime, 'llama-server.exe'))
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('a downloaded Windows engine without the Visual C++ runtime', () => {
  it('gets the runtime the app ships, in each folder that holds a program and lacks it', () => {
    const files = [
      { path: 'llama-cuda/llama-server.exe' },
      { path: 'llama-cuda/ggml-cuda.dll' },
      { path: 'cuda-runtime/cudart64_12.dll' },
      { path: 'tools/sd-cli.exe' },
      { path: 'tools/VCRUNTIME140.dll' }
    ]
    for (const file of files) put(path.join(staging, ...file.path.split('/')), 'engine')

    expect(supplyVcRuntime(staging, files, runtime)).toEqual(['llama-cuda'])

    const engine = fs.readdirSync(path.join(staging, 'llama-cuda')).sort()
    expect(engine).toEqual(['ggml-cuda.dll', 'llama-server.exe', ...RUNTIME_DLLS].sort())
    expect(fs.readFileSync(path.join(staging, 'llama-cuda', 'VCRUNTIME140.dll'), 'utf8')).toBe(
      'runtime VCRUNTIME140.dll'
    )
    // A folder with no program, and one that brought its own runtime, are left as published.
    expect(fs.readdirSync(path.join(staging, 'cuda-runtime'))).toEqual(['cudart64_12.dll'])
    expect(fs.readdirSync(path.join(staging, 'tools')).sort()).toEqual(['VCRUNTIME140.dll', 'sd-cli.exe'])
    expect(fs.readFileSync(path.join(staging, 'tools', 'VCRUNTIME140.dll'), 'utf8')).toBe('engine')
  })

  it('changes nothing when the app has no runtime folder to give', () => {
    const files = [{ path: 'llama-cuda/llama-server.exe' }]
    put(path.join(staging, 'llama-cuda', 'llama-server.exe'))
    expect(supplyVcRuntime(staging, files, null)).toEqual([])
    expect(supplyVcRuntime(staging, files, path.join(root, 'missing'))).toEqual([])
    expect(fs.readdirSync(path.join(staging, 'llama-cuda'))).toEqual(['llama-server.exe'])
  })
})
