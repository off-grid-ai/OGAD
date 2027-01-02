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
  safeStorage: { isEncryptionAvailable: () => false },
  net: { isOnline: () => true }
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
const models = await import('../models-manager')
const { getActiveModal, setActiveModal } = await import('../active-models')
const door = await import('../ogai')
const { drivers } = await import('../nvidia-driver')

let engines: ReturnType<typeof installFakeVoiceEngines>
const fetched: string[] = []
/** What Hugging Face does with a request, when it is not answering at once. */
let huggingFace: (name: string) => Promise<void> = async () => {}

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
    await huggingFace(url.slice(home.length))
    return new Response(KOKORO_FILES[url.slice(home.length)])
  })
  drivers.nvidia = '580.82.07'
  await door.ogai()
})

async function startOver(): Promise<void> {
  await tts.ttsRuntime.evict()
  fs.rmSync(MODELS, { recursive: true, force: true })
  fs.mkdirSync(MODELS)
  engines.onnx.clear()
}

beforeEach(async () => {
  engines.onnx.broken([])
  await startOver()
  fetched.length = 0
  huggingFace = async () => {}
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
  expect(spokenWith()).toEqual([HALF, SMALL])
  expect(fetched).toEqual([`onnx/${SMALL}`])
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

const SETTINGS = ['config.json', 'tokenizer.json', 'tokenizer_config.json']
const ONE_FILE = 'kokoro-82m-v1.0.onnx'
const MB = 1e6

/** Kokoro as the Models page has it. */
async function listed(): Promise<{ files: { name: string; sizeBytes?: number }[] }> {
  const { models: all } = await models.getCatalog()
  return (all as { id: string; files: { name: string }[] }[]).find(
    ({ id }) => id === KOKORO_PACKAGE
  )!
}
const size = ({ files }: Awaited<ReturnType<typeof listed>>): number =>
  files.reduce((sum, { sizeBytes }) => sum + (sizeBytes ?? 0), 0)
const installed = async (): Promise<boolean> =>
  (await models.listInstalled()).includes(KOKORO_PACKAGE)

it.each([
  ['Linux with NVIDIA', 'linux', 'x64', [], [FULL], 326],
  ['a Mac', 'darwin', 'arm64', [], [FULL], 326],
  ['a Mac whose chip fails', 'darwin', 'arm64', ['ane'], [FULL], 326],
  ['Windows', 'win32', 'x64', [], [SMALL, HALF], 256],
  ['Windows where DirectML fails', 'win32', 'x64', ['directml'], [SMALL, HALF], 256],
  [
    'Windows with no chip but the processor',
    'win32',
    'x64',
    ['directml', 'webgpu'],
    [SMALL, HALF],
    256
  ]
])(
  'shows what the voice needs on %s, downloads that, and reads aloud with no download more',
  async (_, platform, arch, broken, weights, megabytes) => {
    computer(platform, arch)
    engines.onnx.broken(broken)
    const shown = await listed()
    expect(Math.round(size(shown) / MB)).toBe(megabytes)
    expect(await installed()).toBe(false)

    expect(await models.downloadModel(KOKORO_PACKAGE)).toEqual({ success: true })
    const needed = [...weights.map((file) => `onnx/${file}`), ...SETTINGS].sort()
    expect([...fetched].sort()).toEqual(needed)
    expect(shown.files.map(({ name }) => name.split(`${KOKORO_PACKAGE}/`)[1]).sort()).toEqual(
      needed
    )
    expect(await installed()).toBe(true)

    fetched.length = 0
    await tts.synthesize('Hello there.', 'af_heart')
    expect(spokenWith()).toHaveLength(1)
    expect(fetched).toEqual([])
  }
)

it('speaks with the one file that older versions downloaded, and fetches the small settings only', async () => {
  computer('linux')
  fs.writeFileSync(path.join(MODELS, ONE_FILE), 'weights')
  setActiveModal('speech', ONE_FILE)
  expect(await installed()).toBe(true)
  expect((await models.getStorageInfo()).models).toContainEqual(
    expect.objectContaining({ id: KOKORO_PACKAGE, active: true })
  )

  await tts.synthesize('Hello there.', 'af_heart')
  expect([...fetched].sort()).toEqual(SETTINGS)
  expect(spokenWith()).toEqual([SMALL])
  expect(fs.existsSync(path.join(MODELS, ONE_FILE))).toBe(false)
  // Still here, still the chosen one.
  expect(await installed()).toBe(true)
  expect(getActiveModal('speech')).toBe(KOKORO_PACKAGE)
  expect((await models.getStorageInfo()).models).toContainEqual(
    expect.objectContaining({ id: KOKORO_PACKAGE, active: true })
  )
})

it('keeps the chosen voice when its package was whole already', async () => {
  computer('linux')
  writeKokoro(MODELS, FULL)
  setActiveModal('speech', ONE_FILE)
  await tts.synthesize('Hello there.', 'af_heart')
  expect(getActiveModal('speech')).toBe(KOKORO_PACKAGE)
  expect((await models.getStorageInfo()).models).toContainEqual(
    expect.objectContaining({ id: KOKORO_PACKAGE, active: true })
  )
})

it('moves the one file once when two ask for the voice together', async () => {
  computer('linux')
  writeKokoro(MODELS, SMALL)
  const home = path.join(MODELS, '.cache', KOKORO_PACKAGE, 'onnx')
  fs.rmSync(path.join(home, SMALL))
  fs.writeFileSync(path.join(MODELS, ONE_FILE), 'weights')
  const { ensureVoiceFiles } = await import('../voices/voice-files')
  const both = await Promise.all([
    ensureVoiceFiles('kokoro', 'af_heart'),
    ensureVoiceFiles('kokoro', 'af_heart')
  ])
  expect(both[0]).toEqual(both[1])
  expect(fs.readdirSync(home)).toEqual([SMALL])
  expect(fetched).toEqual([])
})

it('ends the wait for a voice that is still coming when Stop is pressed, and lets it come', async () => {
  computer('linux')
  let arrive = (): void => {}
  const held = new Promise<void>((resolve) => (arrive = resolve))
  huggingFace = () => held
  const download = models.downloadModel(KOKORO_PACKAGE)
  await vi.waitFor(() => expect(fetched).toHaveLength(1))
  const stop = new AbortController()
  const speech = tts.synthesize('Hello there.', 'af_heart', undefined, { signal: stop.signal })
  const ended = expect(speech).rejects.toThrow(/abort/i)
  await new Promise((resolve) => setTimeout(resolve, 50))
  stop.abort()
  await ended
  arrive()
  expect(await download).toEqual({ success: true })
  expect(spokenWith()).toEqual([])
  await tts.synthesize('Hello there.', 'af_heart')
  expect(spokenWith()).toEqual([FULL])
})

it('counts what a download has brought so far', async () => {
  computer('linux')
  const home = path.join(MODELS, '.cache', KOKORO_PACKAGE, 'onnx')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, `${FULL}.part`), 'half we')
  fs.writeFileSync(path.join(home, `${FULL}.0b9d.part`), 'half')
  expect((await models.getStorageInfo()).totalBytes).toBe(11)
})

it('counts and deletes every file the voice uses', async () => {
  computer('linux')
  await tts.synthesize('Hello there.', 'af_heart')
  const bytes = [...SETTINGS, `onnx/${FULL}`].reduce(
    (sum, name) => sum + KOKORO_FILES[name]!.length,
    0
  )
  const info = await models.getStorageInfo()
  expect(info.models).toContainEqual(expect.objectContaining({ id: KOKORO_PACKAGE, bytes }))
  expect(info.totalBytes).toBe(bytes)
  await tts.ttsRuntime.evict()
  expect(await models.deleteModel(KOKORO_PACKAGE)).toMatchObject({ success: true })
  expect(await installed()).toBe(false)
  expect((await models.getStorageInfo()).totalBytes).toBe(0)
})

it('brings the rest of a download that was stopped half way, and clears what it left', async () => {
  computer('win32')
  writeKokoro(MODELS, SMALL)
  const half = path.join(MODELS, '.cache', KOKORO_PACKAGE, 'onnx', `${HALF}.part`)
  fs.writeFileSync(half, '')
  expect(await installed()).toBe(false)
  expect(await models.downloadModel(KOKORO_PACKAGE)).toEqual({ success: true })
  expect(fetched).toEqual([`onnx/${HALF}`])
  expect(await installed()).toBe(true)

  fs.rmSync(path.join(path.dirname(half), HALF))
  fs.writeFileSync(half, 'half we')
  expect(await models.clearInactiveDownloads()).toMatchObject({ freedBytes: 7 })
  expect(await installed()).toBe(true)
})

it('clears what a voice download left when the app closed, but not one that is running', async () => {
  computer('linux')
  const home = path.join(MODELS, '.cache', KOKORO_PACKAGE, 'onnx')
  const left = path.join(home, `${FULL}.3f2b8c1e-5d4a-4b6f-9c7e-1a2b3c4d5e6f.part`)
  const leave = (): void => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(left, 'half')
  }
  leave()
  const { withStorageDownload } = await import('../model-storage-guard')
  await withStorageDownload(() => models.clearInactiveDownloads())
  expect(fs.existsSync(left)).toBe(true)
  expect(await models.clearInactiveDownloads()).toMatchObject({ freedBytes: 4 })
  expect((await models.getStorageInfo()).totalBytes).toBe(0)
  leave()
  await models.deleteModel(KOKORO_PACKAGE)
  expect(fs.existsSync(left)).toBe(false)
})

it('counts and clears what is left of other weights while the voice speaks with the ones it has', async () => {
  computer('win32')
  writeKokoro(MODELS, SMALL)
  const whole = (await models.getStorageInfo()).totalBytes
  const home = path.join(MODELS, '.cache', KOKORO_PACKAGE, 'onnx')
  const left = path.join(home, `${HALF}.3f2b8c1e-5d4a-4b6f-9c7e-1a2b3c4d5e6f.part`)
  fs.writeFileSync(left, 'half')
  expect(await installed()).toBe(true)
  expect((await models.getStorageInfo()).totalBytes).toBe(whole + 4)

  const { withStorageDownload } = await import('../model-storage-guard')
  await withStorageDownload(() => models.clearInactiveDownloads())
  expect(fs.existsSync(left)).toBe(true)
  expect(await models.clearInactiveDownloads()).toMatchObject({ freedBytes: 4 })
  expect(fs.readdirSync(home)).toEqual([SMALL])
  expect(await installed()).toBe(true)

  fs.writeFileSync(left, 'half')
  await models.deleteModel(KOKORO_PACKAGE)
  expect(fs.readdirSync(home)).toEqual([])
})

it('waits for the download that is running, and fetches nothing twice', async () => {
  computer('linux')
  let arrive = (): void => {}
  const held = new Promise<void>((resolve) => (arrive = resolve))
  huggingFace = () => held
  const download = models.downloadModel(KOKORO_PACKAGE)
  await vi.waitFor(() => expect(fetched).toHaveLength(1))
  const speech = tts.synthesize('Hello there.', 'af_heart')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(fetched).toHaveLength(1)
  arrive()
  expect(await download).toEqual({ success: true })
  await speech
  expect(fetched).toHaveLength(4)
  expect(spokenWith()).toEqual([FULL])
})

it('says in plain words that there is no connection', async () => {
  computer('linux')
  huggingFace = async () => {
    throw new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND huggingface.co'), { code: 'ENOTFOUND' })
    })
  }
  const { NETWORK_UNAVAILABLE_MESSAGE } = await import('../models/download-error')
  await expect(tts.synthesize('Hello there.', 'af_heart')).rejects.toThrow(
    NETWORK_UNAVAILABLE_MESSAGE
  )
})

it('goes to another computer as one file, which speaks there', async () => {
  computer('linux')
  writeKokoro(MODELS, SMALL)
  const sent = (await models.getTransferableModel(KOKORO_PACKAGE))!
  expect(sent.files).toEqual([expect.objectContaining({ name: ONE_FILE, sizeBytes: 7 })])
  const bytes = fs.readFileSync(sent.files[0]!.path)

  await startOver()
  fs.writeFileSync(path.join(MODELS, ONE_FILE), bytes)
  const { path: _path, ...file } = sent.files[0]!
  const manifest = {
    id: sent.id,
    name: sent.name,
    kind: 'voice',
    files: [{ ...file, role: 'primary' as const }]
  }
  expect(await models.registerTransferredModel(manifest as never)).toEqual({
    success: true,
    id: KOKORO_PACKAGE
  })
  expect(await installed()).toBe(true)
  await tts.synthesize('Hello there.', 'af_heart')
  expect(spokenWith()).toEqual([SMALL])
})

it('sends the weights every computer can speak with, and the half-size ones only when alone', async () => {
  computer('win32')
  expect(await models.getTransferableModel(KOKORO_PACKAGE)).toBeNull()
  writeKokoro(MODELS, HALF)
  const sent = async (): Promise<string> =>
    path.basename((await models.getTransferableModel(KOKORO_PACKAGE))!.files[0]!.path)
  expect(await sent()).toBe(HALF)
  writeKokoro(MODELS, SMALL)
  expect(await sent()).toBe(SMALL)
})
