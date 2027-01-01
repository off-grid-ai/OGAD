/**
 * A chip that can't speak gives way to the next one, and each speaks with Kokoro weights of its own. The app's code, the
 * SDK and OGAI-E's server are real. The voice program, Hugging Face, Electron, the platform's name and the NVIDIA driver
 * are not.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { installFakeLlamaEngine } from './harness/fake-llama-engine'
import {
  installFakeVoiceEngines,
  KOKORO_FILES,
  KOKORO_PACKAGE,
  writeKokoro
} from './harness/fake-voice-engines'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-voice-chips-'))
const MODELS = path.join(PROFILE, 'models')
const SMALL = 'model_quantized.onnx'
const HALF = 'model_fp16.onnx'
const FULL = 'model.onnx'
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))
const REAL = { platform: process.platform, arch: process.arch }
/** The computer the app finds itself on. Its engines are up already. */
function computer(platform: string, arch = 'x64'): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  Object.defineProperty(process, 'arch', { value: arch, configurable: true })
}

// The app's code loads here, as it does before the app opens: the hook's time is for starting OGAI-E.
vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
vi.stubEnv('OFFGRID_RESOURCE_DIR', undefined)
const { configureRuntime } = await import('../runtime-env')
configureRuntime({ dataDir: PROFILE, modelsDir: MODELS })
const tts = await import('../tts')
const door = await import('../ogai')
const { drivers } = await import('../nvidia-driver')

let engines: ReturnType<typeof installFakeVoiceEngines>
const fetched: string[] = []

beforeAll(async () => {
  installFakeLlamaEngine(path.join(PROFILE, 'bin'), ['llama', 'llama-cuda'])
  engines = installFakeVoiceEngines(path.join(PROFILE, 'bin'), { executorch: false })
  const ortServer = path.join(PROFILE, 'bin', 'ort-server')
  const built = ['cuda', 'dml', 'coreml', 'webgpu', 'cpu']
  fs.writeFileSync(path.join(ortServer, 'chips.json'), JSON.stringify(built))
  fs.writeFileSync(path.join(ortServer, 'libcublasLt.so.13'), "NVIDIA's library")
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const home = `https://huggingface.co/${KOKORO_PACKAGE}/resolve/main/`
    if (!url.startsWith(home)) return real(input, init)
    fetched.push(url.slice(home.length))
    return new Response(KOKORO_FILES[url.slice(home.length)])
  })
  drivers.nvidia = '580.82.07'
  await door.ogai()
})

async function startOver(): Promise<void> {
  await tts.ttsRuntime.evict()
  fs.rmSync(MODELS, { recursive: true, force: true })
  engines.onnx.clear()
}

beforeEach(async () => {
  engines.onnx.broken([])
  await startOver()
  fetched.length = 0
})

afterAll(async () => {
  computer(REAL.platform, REAL.arch)
  await door.stopOgai()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

const spokenWith = (): string[] => engines.onnx.requests().map(({ model }) => path.basename(model))
async function speechStatus(): Promise<unknown> {
  const { runtimeBackendSnapshot } = await import('../runtime-backends')
  return runtimeBackendSnapshot().find(({ id }) => id === 'speech')
}

it("speaks with the processor's own weights when DirectML can't, says why, and stays there", async () => {
  computer('win32')
  engines.onnx.broken(['directml', 'webgpu'])
  writeKokoro(MODELS, HALF)
  writeKokoro(MODELS, SMALL)
  await tts.synthesize('Hello there.', 'af_heart')
  await tts.synthesize('And again.', 'af_heart')
  expect(spokenWith()).toEqual([SMALL, SMALL])
  expect(fetched).toEqual([])
  expect(await speechStatus()).toMatchObject({
    backend: 'CPU',
    fallbackReason: expect.stringMatching(/\S/)
  })
})

it('uses the half-size weights on DirectML, and fetches others only for the chip that needs them', async () => {
  computer('win32')
  writeKokoro(MODELS, HALF)
  await tts.synthesize('Hello there.', 'af_heart')
  expect(spokenWith()).toEqual([HALF])
  expect(fetched).toEqual([])

  await tts.ttsRuntime.evict()
  engines.onnx.broken(['directml'])
  await tts.synthesize('Hello there.', 'af_heart')
  expect(spokenWith()).toEqual([HALF, FULL])
  expect(fetched).toEqual([`onnx/${FULL}`])
})

it.each([
  ['Windows', 'win32', 'x64', ['directml', 'webgpu']],
  ['a Mac', 'darwin', 'arm64', ['ane']],
  ['Linux with NVIDIA', 'linux', 'x64', ['cuda']]
])('steps down to the processor on %s', async (_, platform, arch, broken) => {
  computer(platform, arch)
  // With one file, that one speaks on any chip, and nothing is downloaded.
  for (const weights of [FULL, SMALL]) {
    await startOver()
    writeKokoro(MODELS, weights)
    await tts.synthesize('Hello there.', 'af_heart')
    engines.onnx.broken(broken)
    await tts.ttsRuntime.evict()
    await tts.synthesize('And again.', 'af_heart')
    expect(spokenWith()).toEqual([weights, weights])
    engines.onnx.broken([])
  }
  // With both, the processor gets its own.
  await startOver()
  writeKokoro(MODELS, FULL)
  writeKokoro(MODELS, SMALL)
  await tts.synthesize('Hello there.', 'af_heart')
  engines.onnx.broken(broken)
  await tts.ttsRuntime.evict()
  await tts.synthesize('And again.', 'af_heart')
  expect(spokenWith()).toEqual([FULL, SMALL])
  expect(fetched).toEqual([])
})

it('loads the same file again for the next chip after one gave back silence', async () => {
  computer('linux')
  writeKokoro(MODELS, FULL)
  engines.onnx.silent()
  await tts.synthesize('Hello there.', 'af_heart')
  expect(spokenWith()).toEqual([FULL, FULL])
  expect(await speechStatus()).toMatchObject({
    backend: 'CPU',
    fallbackReason: expect.stringContaining('silent')
  })
})
