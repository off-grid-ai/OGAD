/**
 * The pointing model: loaded on OGAI-E beside the chat model, asked by name, and freed. The app, the SDK and OGAI-E's
 * server are real; the engine programs are not (harness/fake-llama-engine).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  processAlive,
  useModelBrain,
  type FakeLlamaEngine
} from '../../__tests__/harness/fake-llama-engine'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-grounder-runtime-'))
vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

import { GrounderRuntime } from '../grounder-runtime'
import { ogai, stopOgai } from '../../ogai'
import { llm } from '../../llm'
import { remoteContextWindow, streamRemoteChatCompletion } from '../../llm/remote-chat'

const modelId = 'bartowski/tencent_UI-Mate-9B-GGUF'
let engine: FakeLlamaEngine
let runtime: GrounderRuntime

beforeEach(() => {
  const bin = fs.mkdtempSync(path.join(PROFILE, 'bin-'))
  vi.stubEnv('OFFGRID_BIN_DIR', bin)
  engine = installFakeLlamaEngine(bin)
  runtime = new GrounderRuntime()
  const models = llm.getModelsDir()
  fs.mkdirSync(models, { recursive: true })
  for (const name of ['tencent_UI-Mate-9B-Q4_K_M.gguf', 'mmproj-tencent_UI-Mate-9B-f16.gguf'])
    fs.writeFileSync(
      path.join(models, name),
      Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(2048)])
    )
})

afterEach(async () => {
  await runtime.shutdown()
  await stopOgai()
})

afterAll(() => {
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('GrounderRuntime', () => {
  it('answers grounding requests, stays loaded between them, and frees its memory', async () => {
    engine.reply({ choices: [{ message: { role: 'assistant', content: 'Click the button.' } }] })
    const { endpoint, apiKey, model, computeBackend } = await runtime.connection(modelId)
    expect({ endpoint, apiKey }).toEqual({ endpoint: '', apiKey: '' })
    expect(runtime.running).toBe(true)
    expect(await runtime.health()).toBe(true)
    expect(computeBackend).toMatch(/Vulkan|Metal/)

    const response = await (
      await ogai()
    ).pass('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Find the button.' }] })
    })
    expect((await response.json()).choices[0].message.content).toBe('Click the button.')

    // With fewer picture tokens it clicks in the wrong place.
    const [launch] = engine.launches()
    expect(launch!.args.join(' ')).toContain('--image-min-tokens 1024')
    await runtime.connection(modelId)
    expect(engine.launches()).toHaveLength(1)

    await runtime.shutdown()
    expect(runtime.running).toBe(false)
    expect(processAlive(launch!.pid)).toBe(false)
  })

  it('is asked where to click through OGAI-E, never at an address', async () => {
    const brain = await useModelBrain(engine, () => 'click(120, 40)')
    try {
      const connection = await runtime.connection(modelId)
      fs.writeFileSync(path.join(engine.binDir, 'context'), '8192')
      expect(await remoteContextWindow(connection)).toBe(8192)
      const heard: string[] = []
      const { content } = await streamRemoteChatCompletion({
        remote: connection,
        request: { messages: [{ role: 'user', content: 'Find Save.' }], temperature: 0 },
        onDelta: (text) => heard.push(text),
        options: {}
      })
      expect(content).toBe('click(120, 40)')
      expect(heard.join('')).toBe(content)
      expect(brain.requests).toHaveLength(1)
      expect(brain.requests[0]).toMatchObject({ prompt: 'Find Save.\n', body: { temperature: 0 } })
    } finally {
      await brain.close()
    }
  })

  it('says when the model or the engine is missing', async () => {
    await expect(runtime.connection('missing')).rejects.toThrow('not installed')
    fs.rmSync(path.join(engine.binDir, 'resources'), { recursive: true })
    await expect(runtime.connection(modelId)).rejects.toThrow('engine is missing')
  })

  it('says the model is too large when memory runs out', async () => {
    engine.outOfMemory('llama')
    await expect(runtime.connection(modelId)).rejects.toThrow(/memory/i)
    expect(runtime.running).toBe(false)
  })

  it('comes back by itself when its engine stops', async () => {
    await runtime.connection(modelId)
    process.kill(engine.launches()[0]!.pid, 'SIGKILL')
    await vi.waitFor(() => expect(engine.launches()).toHaveLength(2), 10_000)
    await vi.waitFor(() => expect(runtime.running).toBe(true), 10_000)
    expect(await runtime.health()).toBe(true)
  }, 25_000)

  it('stops trying after it keeps stopping, and starts again when asked', async () => {
    await runtime.connection(modelId)
    for (let times = 1; times <= 4; times++) {
      await vi.waitFor(() => expect(runtime.running).toBe(true), 10_000)
      expect(engine.launches()).toHaveLength(times)
      process.kill(engine.launches().at(-1)!.pid, 'SIGKILL')
      await vi.waitFor(() => expect(runtime.running).toBe(false), 10_000)
    }
    const { runtimeBackendSnapshot } = await import('../../runtime-backends')
    await vi.waitFor(() =>
      expect(runtimeBackendSnapshot().find(({ id }) => id === 'grounding')?.detail).toContain(
        'restart limit'
      )
    )
    await runtime.restart()
    expect(runtime.running).toBe(true)
  }, 45_000)
})
