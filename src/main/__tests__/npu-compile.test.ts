// @vitest-environment node
/**
 * The Intel NPU's first compile of a chat model, run in the background. The engine is a real process
 * (harness/fake-llama-engine, installed as the OpenVINO build's llama-server): NpuCompiler spawns it,
 * polls its /health and stops it for real. `hold` keeps it loading, as an 8-minute NPU compile does.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  processAlive,
  unusedPort,
  writeGguf,
  type FakeLlamaEngine
} from './harness/fake-llama-engine'

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-npu-compile-'))
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] }
}))

const { NpuCompiler, npuCompileKey, npuWaitReason } = await import('../npu-compile')
type NpuCompileJob = import('../npu-compile').NpuCompileJob
type Compiler = InstanceType<typeof NpuCompiler>

let root = ''
let engine: FakeLlamaEngine
let compiler: Compiler

async function setUp(): Promise<void> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-npu-'))
  engine = installFakeLlamaEngine(path.join(root, 'bin'), ['llama-openvino'])
  compiler = new NpuCompiler({ cacheDir: () => path.join(root, 'cache'), pollMs: 25 })
}

afterEach(async () => {
  compiler.cancel()
  await compiler.whenIdle()
  fs.rmSync(root, { recursive: true, force: true })
})

async function job(
  name: string,
  cacheDir = path.join(root, 'cache')
): Promise<{ key: string; job: NpuCompileJob }> {
  const modelPath = writeGguf(path.join(root, 'models'), name)
  const port = await unusedPort()
  const args = ['-m', modelPath, '--port', String(port), '-c', '8192', '-ngl', '99']
  return {
    key: npuCompileKey(modelPath, args),
    job: {
      modelPath,
      serverPath: path.join(engine.binDir, 'llama-openvino', 'llama-server'),
      args,
      port,
      env: { GGML_OPENVINO_DEVICE: 'NPU', GGML_OPENVINO_COMPILED_MODEL_CACHE_DIR: cacheDir }
    }
  }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
  expect(check()).toBe(true)
}

describe('NpuCompiler', () => {
  it('compiles in the background, then the model is ready', async () => {
    await setUp()
    const { key, job: compile } = await job('qwen.gguf')
    expect(compiler.state(key)).toEqual({ state: 'cold' })
    engine.hold()
    expect(compiler.compile(key, compile, 'request').state).toBe('compiling')
    await until(() => engine.launches().length === 1)
    expect(npuWaitReason(compiler.state(key))).toBe('compiling (first use, ~8 min)')

    engine.release()
    await compiler.whenIdle()
    expect(compiler.state(key)).toEqual({ state: 'ready' })
    expect(npuWaitReason(compiler.state(key))).toBeUndefined()
    // The compile's own server stopped once the model was compiled.
    expect(processAlive(engine.launches()[0]!.pid)).toBe(false)
    expect(fs.existsSync(path.join(root, 'cache', 'qwen.gguf.blob'))).toBe(true)
  })

  it('stays ready across a restart of the app: the marker is on disk', async () => {
    await setUp()
    const { key, job: compile } = await job('qwen.gguf')
    compiler.compile(key, compile, 'prewarm')
    await compiler.whenIdle()
    const restarted = new NpuCompiler({ cacheDir: () => path.join(root, 'cache') })
    expect(restarted.state(key)).toEqual({ state: 'ready' })
  })

  it('another graph setting is another compile', async () => {
    await setUp()
    const modelPath = writeGguf(path.join(root, 'models'), 'qwen.gguf')
    expect(npuCompileKey(modelPath, ['-m', modelPath, '--port', '1', '-c', '8192'])).toBe(
      npuCompileKey(modelPath, ['-m', modelPath, '--port', '2', '-c', '8192'])
    )
    expect(npuCompileKey(modelPath, ['-c', '8192'])).not.toBe(npuCompileKey(modelPath, ['-c', '4096']))
  })

  it('runs one compile at a time, and a request goes before the prewarms waiting', async () => {
    await setUp()
    const first = await job('first.gguf')
    const second = await job('second.gguf')
    const asked = await job('asked.gguf')
    engine.hold()
    compiler.compile(first.key, first.job, 'prewarm')
    expect(compiler.compile(second.key, second.job, 'prewarm').state).toBe('queued')
    expect(compiler.compile(asked.key, asked.job, 'request').state).toBe('queued')
    await until(() => engine.launches().length === 1)

    engine.release()
    await compiler.whenIdle()
    expect(engine.launches().map(({ args }) => path.basename(args[1]!))).toEqual([
      'first.gguf',
      'asked.gguf',
      'second.gguf'
    ])
    for (const { key } of [first, second, asked]) expect(compiler.state(key).state).toBe('ready')
  })

  it('cancels a running compile without calling it failed', async () => {
    await setUp()
    const { key, job: compile } = await job('qwen.gguf')
    engine.hold()
    compiler.compile(key, compile, 'prewarm')
    await until(() => engine.launches().length === 1)
    compiler.cancel(key)
    await compiler.whenIdle()
    expect(compiler.state(key)).toEqual({ state: 'cold' })
    expect(processAlive(engine.launches()[0]!.pid)).toBe(false)
  })

  it('reports a compile the engine could not do, and keeps it until a retry', async () => {
    await setUp()
    const { key, job: compile } = await job('qwen.gguf')
    engine.outOfMemory('llama-openvino')
    compiler.compile(key, compile, 'request')
    await compiler.whenIdle()
    const failed = compiler.state(key)
    expect(failed.state).toBe('failed')
    expect(npuWaitReason(failed)).toMatch(/^NPU compile failed: .*memory/i)
    // A request does not start it again on its own; a new download (retry) does.
    expect(compiler.compile(key, compile, 'request').state).toBe('failed')
    expect(engine.launches()).toHaveLength(1)
    fs.rmSync(path.join(engine.binDir, 'llama-openvino.oom'))
    compiler.compile(key, compile, 'prewarm', true)
    await compiler.whenIdle()
    expect(compiler.state(key)).toEqual({ state: 'ready' })
  })

  it('reports a cache OpenVINO did not write', async () => {
    await setUp()
    const { key, job: compile } = await job('qwen.gguf')
    engine.noCacheWrite()
    compiler.compile(key, compile, 'request')
    await compiler.whenIdle()
    expect(compiler.state(key)).toEqual({
      state: 'failed',
      reason: `OpenVINO wrote no compiled model to ${path.join(root, 'cache')}`
    })
  })

  it('reports a cache folder it cannot write', async () => {
    await setUp()
    const blocked = path.join(root, 'blocked')
    fs.writeFileSync(blocked, 'a file, not a folder')
    const { key, job: compile } = await job('qwen.gguf', path.join(blocked, 'cache'))
    compiler.compile(key, compile, 'request')
    await compiler.whenIdle()
    const state = compiler.state(key)
    expect(state.state).toBe('failed')
    expect(npuWaitReason(state)).toMatch(/cannot write the compiled model cache/)
    expect(engine.launches()).toHaveLength(0)
  })
})
