/**
 * The Decision runtime loads a model, asks it to choose, and frees it. The engine programs are the
 * only fake: OGAI-E's (harness/fake-llama-engine) for the Decider, and Kev's Python for Kev.
 * Model files sit in a temp models folder the way a download leaves them; the catalog, artifact
 * resolution, the SDK, OGAI-E's server and the HTTP calls are the real ones.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  processAlive,
  writeGguf,
  type FakeLlamaEngine
} from '../../__tests__/harness/fake-llama-engine'
import {
  installFakeKevRuntime,
  installKevModel,
  type FakeKevRuntime,
  type KevStart
} from '../../__tests__/harness/fake-kev-runtime'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-decision-runtime-'))
const previous = { data: process.env.OFFGRID_DATA_DIR, bin: process.env.OFFGRID_BIN_DIR }
process.env.OFFGRID_DATA_DIR = ROOT

vi.mock('electron', () => ({
  app: { getPath: () => ROOT, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

import { DecisionRuntime, DecisionRuntimeError } from '../decision-runtime'
import { DECIDER_2B, KEV_4B_ID, KEV_9B_ID } from '../../models-manager'
import { llm } from '../../llm'
import { stopOgai } from '../../ogai'

let bin: string
let engine: FakeLlamaEngine
let kev: FakeKevRuntime
const runtimes: DecisionRuntime[] = []

function runtime(): DecisionRuntime {
  const created = new DecisionRuntime()
  runtimes.push(created)
  return created
}

function modelsDir(): string {
  return llm.getModelsDir()
}

/** The Decider's GGUF, where its download puts it. */
function installDecider(): void {
  writeGguf(modelsDir(), DECIDER_2B.files[0]!.name)
}

const installKev = (modelId: string): { checkpoint: string; base: string } =>
  installKevModel(modelsDir(), modelId)
const kevStarts = (): KevStart[] => kev.starts()
const kevReply = (body: unknown): void => kev.reply(body)

/** What llama-server says for one forced token with these option probabilities. */
const tokenProbabilities = (probs: Record<string, number>): Record<string, unknown> => ({
  choices: [
    {
      text: 'B',
      logprobs: {
        content: [{ top_probs: Object.entries(probs).map(([token, prob]) => ({ token, prob })) }]
      }
    }
  ]
})

beforeEach(async () => {
  fs.rmSync(path.join(ROOT, 'models'), { recursive: true, force: true })
  bin = fs.mkdtempSync(path.join(ROOT, 'bin-'))
  process.env.OFFGRID_BIN_DIR = bin
  engine = installFakeLlamaEngine(bin, ['llama'])
  kev = installFakeKevRuntime(bin)
})

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((created) => created.shutdown()))
  await stopOgai()
  for (const { pid } of [...engine.launches(), ...kevStarts()])
    if (processAlive(pid)) process.kill(pid, 'SIGKILL')
})

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true })
  if (previous.data === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previous.data
  if (previous.bin === undefined) delete process.env.OFFGRID_BIN_DIR
  else process.env.OFFGRID_BIN_DIR = previous.bin
})

describe('DecisionRuntime', () => {
  it('starts, reuses, decides with, checks, and stops a local decision server', async () => {
    installDecider()
    engine.reply(tokenProbabilities({ A: 0.2, B: 0.8 }))
    const decision = runtime()
    await decision.start(DECIDER_2B.id)

    expect(decision.running).toBe(true)
    expect(decision.activeModelId).toBe(DECIDER_2B.id)
    const [launch] = engine.launches()
    const modelArg = launch!.args[launch!.args.indexOf('-m') + 1]!
    expect(fs.realpathSync(modelArg)).toBe(
      fs.realpathSync(path.join(modelsDir(), DECIDER_2B.files[0]!.name))
    )

    await decision.start(DECIDER_2B.id)
    expect(engine.launches()).toHaveLength(1)
    await expect(decision.decide('state', 'next?', ['A', 'B'])).resolves.toEqual({
      choice: 1,
      confidence: 0.8,
      probabilities: [0.2, 0.8]
    })
    expect(engine.requests().some((line) => line.startsWith('POST /v1/completions'))).toBe(true)
    await expect(decision.health()).resolves.toBe(true)

    await decision.shutdown()
    expect(processAlive(launch!.pid)).toBe(false)
    expect(decision.running).toBe(false)
    expect(decision.activeModelId).toBeNull()
    await expect(decision.health()).resolves.toBe(false)
    await expect(decision.decide('state', 'next?', ['A'])).rejects.toMatchObject({
      code: 'startup'
    })
  })

  it('reports a missing model, a Kev model without all its files, and a missing engine', async () => {
    await expect(runtime().start(DECIDER_2B.id)).rejects.toEqual(
      expect.objectContaining<Partial<DecisionRuntimeError>>({ code: 'missing' })
    )

    // Kev is not complete until every file it reads is there.
    const { base } = installKev(KEV_4B_ID)
    fs.rmSync(path.join(base, 'model-1.safetensors'))
    await expect(runtime().start(KEV_4B_ID)).rejects.toMatchObject({ code: 'missing' })
    expect(kevStarts()).toHaveLength(0)

    installDecider()
    fs.rmSync(path.join(bin, 'resources'), { recursive: true, force: true })
    await expect(runtime().start(DECIDER_2B.id)).rejects.toThrow('engine is missing')
    expect(engine.launches()).toHaveLength(0)
  })

  it('asks Kev, and gives how likely each option is', async () => {
    const { checkpoint, base } = installKev(KEV_4B_ID)
    kevReply({
      answers: {
        decision: { choice: 'option_1', probabilities: { option_0: 2, option_1: 6, option_2: 2 } }
      }
    })
    const decision = runtime()
    await decision.start(KEV_4B_ID)
    await expect(decision.decide('screen', 'next?', ['A', 'B', 'C'])).resolves.toEqual({
      choice: 1,
      confidence: 0.6,
      probabilities: [0.2, 0.6, 0.2]
    })
    expect(kevStarts()).toMatchObject([{ run: checkpoint, base }])
    expect(decision.running).toBe(true)
    await expect(decision.health()).resolves.toBe(true)

    await decision.shutdown()
    expect(processAlive(kevStarts()[0]!.pid)).toBe(false)
    await expect(decision.health()).resolves.toBe(false)
  })

  it('runs Kev 9B on its own installed checkpoint the same way', async () => {
    installKev(KEV_4B_ID)
    const { checkpoint, base } = installKev(KEV_9B_ID)
    kevReply({
      answers: { decision: { choice: 'option_0', probabilities: { option_0: 3, option_1: 1 } } }
    })
    const decision = runtime()
    await decision.start(KEV_9B_ID)
    const [start] = kevStarts()
    expect(start?.run).toBe(checkpoint)
    expect(start?.base).toBe(base)
    await expect(decision.decide('screen', 'next?', ['A', 'B'])).resolves.toEqual({
      choice: 0,
      confidence: 0.75,
      probabilities: [0.75, 0.25]
    })
  })

  it('answers a decision asked after Kev stopped by itself', async () => {
    installKev(KEV_4B_ID)
    const decision = runtime()
    await decision.start(KEV_4B_ID)
    process.kill(kevStarts()[0]!.pid, 'SIGKILL')
    await vi.waitFor(async () => expect(await decision.health()).toBe(false))
    await expect(decision.decide('screen', 'next?', ['A', 'B'])).resolves.toMatchObject({
      choice: 0
    })
    expect(kevStarts()).toHaveLength(2)
  })

  it('rejects invalid Kev responses and classifies startup memory failures', async () => {
    installKev(KEV_4B_ID)
    kevReply({ answers: { decision: { choice: 'unknown', probabilities: {} } } })
    const kev = runtime()
    await kev.start(KEV_4B_ID)
    await expect(kev.decide('screen', 'next?', ['A', 'B'])).rejects.toThrow(
      'did not say how likely each answer is'
    )
    await kev.shutdown()

    // The GPU runs out of memory, and so does the CPU after it.
    installDecider()
    engine.outOfMemory('llama')
    await expect(runtime().start(DECIDER_2B.id)).rejects.toMatchObject({ code: 'out_of_memory' })
  })
})
