/**
 * Every voice speaks through OGAI-E: Kokoro, Piper and ExecuTorch. The app's code, the SDK and OGAI-E's server are real;
 * the voice programs, Hugging Face and Electron are not.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { executorchVoiceFiles, PIPER_VOICE_REPOSITORY, piperVoice } from '@offgrid/speech'
import { installFakeLlamaEngine } from './harness/fake-llama-engine'
import {
  installFakeVoiceEngines,
  KOKORO_FILES,
  KOKORO_PACKAGE,
  writeKokoro,
  writePiper
} from './harness/fake-voice-engines'
import { requestsTo } from './harness/ogai-requests'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-voices-ogai-'))
const MODELS = path.join(PROFILE, 'models')
const GERMAN = piperVoice('piper:de_DE-thorsten-medium')!
const LONG = 'The boat is ready. It leaves the harbour at noon. Bring a coat, a map and some water.'
/** What the renderer can call, by channel. */
const ipc = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, work: (...args: unknown[]) => unknown) => ipc.set(channel, work),
    on: (channel: string, work: (...args: unknown[]) => unknown) => ipc.set(channel, work)
  },
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let engines: ReturnType<typeof installFakeVoiceEngines>
let tts: typeof import('../tts')
let door: typeof import('../ogai')
let log: typeof import('../ai-request-log')
/** What Hugging Face has, by address. */
const hub = new Map<string, string>()
const fetched: string[] = []
/** What OGAI-E was asked to speak. */
const asked = requestsTo('/v1/run')
let gate: Promise<void> | undefined

beforeAll(async () => {
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
  vi.stubEnv('OFFGRID_RESOURCE_DIR', undefined)
  installFakeLlamaEngine(path.join(PROFILE, 'bin'))
  engines = installFakeVoiceEngines(path.join(PROFILE, 'bin'))
  const { configureRuntime } = await import('../runtime-env')
  configureRuntime({ dataDir: PROFILE, modelsDir: MODELS })
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith('https://huggingface.co/')) return real(input, init)
    fetched.push(url)
    await gate
    const file = hub.get(url)
    if (file === undefined) return new Response('no', { status: 404 })
    return new Response(file, { headers: { 'content-length': String(file.length) } })
  })
  tts = await import('../tts')
  door = await import('../ogai')
  log = await import('../ai-request-log')
})

beforeEach(async () => {
  await tts.ttsRuntime.evict()
  fs.rmSync(MODELS, { recursive: true, force: true })
  fs.mkdirSync(MODELS, { recursive: true })
  engines.onnx.fail(null)
  engines.executorch.fail(null)
  hub.clear()
  fetched.length = 0
  gate = undefined
})

afterAll(async () => {
  await door.stopOgai()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

const bytesOf = ({ dataUrl }: { dataUrl: string }): Buffer =>
  Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
const samplesIn = (wav: Buffer): number => (wav.length - 44) / 2

function publishKokoro(): void {
  for (const [name, text] of Object.entries(KOKORO_FILES))
    hub.set(`https://huggingface.co/${KOKORO_PACKAGE}/resolve/main/${name}`, text)
}
function publishExecutorch(voice: string): void {
  for (const { url } of executorchVoiceFiles(voice)) hub.set(url, `file ${url}`)
}
/** Where the last request was spoken, as the local API tells its callers. */
async function ranOn(work: () => Promise<unknown>): Promise<Record<string, unknown> | undefined> {
  const seen: Parameters<typeof log.withRanOnCapture>[0] = []
  await log.withRanOnCapture(seen, work)
  return seen.at(-1) as Record<string, unknown> | undefined
}

it('speaks with the Kokoro already on this computer, the first sentence first, and downloads nothing', async () => {
  const weights = writeKokoro(MODELS)
  const heard: Buffer[] = []
  const said = bytesOf(
    await tts.synthesize(LONG, 'af_heart', undefined, {
      onPass: ({ index, count, dataUrl }) => {
        expect(index).toBe(heard.length)
        expect(count).toBeGreaterThan(1)
        heard.push(bytesOf({ dataUrl }))
      }
    })
  )
  expect(heard.length).toBeGreaterThan(1)
  expect(samplesIn(said)).toBeGreaterThanOrEqual(
    heard.reduce((sum, wav) => sum + samplesIn(wav), 0)
  )
  expect(engines.onnx.requests().map(({ model }) => model)).toEqual(heard.map(() => weights))
  expect(fetched).toEqual([])
})

it('finds Kokoro in a models folder from before, and speaks French with it', async () => {
  const before = path.join(PROFILE, 'other-models')
  const weights = writeKokoro(before, 'model_quantized.onnx')
  const { addModelScanFolder } = await import('../model-storage-choice')
  addModelScanFolder(PROFILE, before)
  await tts.synthesize('Bonjour, ami.', 'ff_siwis')
  expect(engines.onnx.requests().at(-1)).toEqual({
    model: weights,
    input: 'BONJOUR, AMI.',
    voice: 'ff_siwis'
  })
  expect(fetched).toEqual([])
  fs.rmSync(before, { recursive: true })
})

it('takes a copy of the one Kokoro file in a models folder from before, and leaves that folder alone', async () => {
  publishKokoro()
  const before = path.join(PROFILE, 'other-models')
  const file = path.join(before, 'kokoro-82m-v1.0.onnx')
  fs.mkdirSync(before)
  fs.writeFileSync(file, 'weights')
  const { addModelScanFolder } = await import('../model-storage-choice')
  const { kokoroModelFiles } = await import('../voices/voice-files')
  addModelScanFolder(PROFILE, before)
  expect(kokoroModelFiles().map(({ name }) => name)).toEqual([path.basename(file)])
  await tts.synthesize('Hello there.', 'af_heart')
  expect(engines.onnx.requests().at(-1)?.model).toMatch(
    new RegExp(`^${MODELS}.*model_quantized.onnx$`)
  )
  expect(fetched.some((url) => url.endsWith('.onnx'))).toBe(false)
  expect(fs.readdirSync(before)).toEqual([path.basename(file)])
  // Its own copy is the one it lists from now on.
  expect(kokoroModelFiles().map(({ name }) => name)).not.toContain(path.basename(file))
  fs.rmSync(before, { recursive: true })
})

it('downloads Kokoro once for everyone who asks, and says how far it is', async () => {
  publishKokoro()
  const progress: (number | null)[] = []
  await Promise.all([
    tts.prepareVoiceAssets('af_heart', ({ percentage }) => progress.push(percentage)),
    tts.prepareVoiceAssets('bf_emma')
  ])
  expect(progress.at(-1)).toBe(100)
  expect(fetched).toHaveLength(4)
  await tts.synthesize('Hello.', 'am_adam')
  expect(fetched).toHaveLength(4)
})

it('keeps nothing of a download that broke, says why, and gets it the next time', async () => {
  publishKokoro()
  const tokenizer = `https://huggingface.co/${KOKORO_PACKAGE}/resolve/main/tokenizer.json`
  hub.delete(tokenizer)
  await expect(tts.prepareVoiceAssets('af_heart')).rejects.toThrow('Voice download failed (404)')
  expect(
    fs.readdirSync(MODELS, { recursive: true }).filter((name) => /part|onnx$/.test(String(name)))
  ).toEqual([])
  hub.set(tokenizer, KOKORO_FILES['tokenizer.json']!)
  await tts.prepareVoiceAssets('af_heart')
})

it('speaks a Piper voice from its files, at its own sample rate', async () => {
  const model = writePiper(MODELS, GERMAN.file)
  const said = bytesOf(await tts.synthesize('Guten Tag.', GERMAN.id))
  expect(said.readUInt32LE(24)).toBe(22_050)
  expect(engines.onnx.requests().at(-1)?.model).toBe(model)
  expect(JSON.parse(asked.at(-1)!.body)).toMatchObject({ provider: { prefer_devices: ['cpu'] } })
  expect(fetched).toEqual([])
})

it('refuses a damaged Piper download, keeps none of it, and says that', async () => {
  const url = `${PIPER_VOICE_REPOSITORY}${GERMAN.file}`
  hub.set(url, 'not the voice')
  hub.set(`${url}.json`, '{}')
  await expect(tts.prepareVoiceAssets(GERMAN.id)).rejects.toThrow('The voice download was damaged')
  expect(
    fs.readdirSync(path.join(MODELS, 'piper')).filter((name) => !name.endsWith('.json'))
  ).toEqual([])
  await expect(tts.synthesize('Guten Tag.', GERMAN.id)).rejects.toThrow('damaged')
})

it('offers a Piper voice for a reply in its language, and picks it once it is here', async () => {
  const reply = 'Goedemorgen, ik vind het erg leuk om je vandaag te ontmoeten. Hoe gaat het met je?'
  const { offer } = await tts.replyVoice(reply, undefined, 'en')
  expect(offer?.id).toMatch(/^piper:nl_NL/)
  writePiper(MODELS, piperVoice(offer!.id)!.file)
  expect(await tts.replyVoice(reply, undefined, 'en')).toEqual({ voice: offer!.id })
})

it('speaks German with ExecuTorch, downloaded once with its progress', async () => {
  publishExecutorch('df_anna')
  const progress: (number | null)[] = []
  await tts.prepareVoiceAssets('df_anna', ({ percentage }) => progress.push(percentage))
  expect(progress.at(-1)).toBe(100)
  const files = fetched.length
  expect(files).toBe(executorchVoiceFiles('df_anna').length)
  const ran = await ranOn(() => tts.synthesize('Guten Tag.', 'df_anna'))
  expect(ran).toMatchObject({ backend: 'cpu', engine: 'executorch' })
  expect(engines.executorch.requests().at(-1)).toMatchObject({
    input: 'Guten Tag.',
    voice: 'df_anna'
  })
  expect(fetched).toHaveLength(files)
})

it('speaks an ExecuTorch voice an earlier version downloaded, with no new download', async () => {
  const folder = path.join(MODELS, '.cache', 'executorch-speech')
  fs.mkdirSync(folder, { recursive: true })
  const index: Record<string, { url: string; bytes: number; etag: string }> = {}
  for (const { part, url } of executorchVoiceFiles('pm_mateusz')) {
    const hash = createHash('sha256').update(url).digest('hex').slice(0, 12)
    const name = `${part}-${hash}-${url.split('/').at(-1)}`
    fs.writeFileSync(path.join(folder, name), 'kept')
    index[name] = { url, bytes: 4, etag: '"x"' }
  }
  fs.writeFileSync(path.join(folder, 'index.json'), JSON.stringify(index))
  await tts.synthesize('Dzień dobry.', 'pm_mateusz')
  expect(engines.executorch.requests().at(-1)).toMatchObject({ model: folder, voice: 'pm_mateusz' })
  expect(fetched).toEqual([])
})

it('hands the text to ExecuTorch when Kokoro fails, and plays nothing twice', async () => {
  writeKokoro(MODELS)
  publishExecutorch('af_heart')
  engines.onnx.fail('out of memory')
  const heard: number[] = []
  const ran = await ranOn(() =>
    tts.synthesize(LONG, 'af_heart', undefined, { onPass: ({ index }) => heard.push(index) })
  )
  expect(ran).toMatchObject({ engine: 'executorch' })
  expect(heard).toEqual(heard.map((_, i) => i))
  expect(heard.length).toBeGreaterThan(1)
})

it('answers an API request with the voice it has while the faster one downloads, and says so', async () => {
  publishExecutorch('af_heart')
  const { ensureVoiceFiles, voiceFiles } = await import('../voices/voice-files')
  await ensureVoiceFiles('executorch', 'af_heart')
  publishKokoro()
  let open = (): void => {}
  gate = new Promise((resolve) => (open = resolve))
  const first = await ranOn(() =>
    tts.synthesize('Hello.', 'af_heart', undefined, { answerWhileDownloading: true })
  )
  expect(first).toMatchObject({
    engine: 'executorch',
    takeover: expect.stringContaining('downloading')
  })
  open()
  await vi.waitFor(() => expect(voiceFiles('kokoro', 'af_heart')).toBeDefined())
  const next = await ranOn(() =>
    tts.synthesize('Hello.', 'af_heart', undefined, { answerWhileDownloading: true })
  )
  expect(next).toMatchObject({ engine: 'onnxruntime' })
})

it('stops when the caller leaves, and nothing else speaks', async () => {
  writeKokoro(MODELS)
  engines.onnx.hold()
  const before = engines.executorch.requests().length
  const asked = engines.onnx.requests().length
  const caller = new AbortController()
  const speaking = tts.synthesize(LONG, 'af_heart', undefined, {
    parallel: true,
    signal: caller.signal
  })
  const stopped = expect(speaking).rejects.toThrow('gone')
  await vi.waitFor(() => expect(engines.onnx.requests().length).toBeGreaterThan(asked))
  caller.abort(new Error('gone'))
  await stopped
  engines.onnx.release()
  expect(engines.executorch.requests()).toHaveLength(before)
})

it('ends read aloud at Stop while its voice downloads or waits for its turn, and the next one speaks', async () => {
  publishKokoro()
  let arrive = (): void => {}
  gate = new Promise<void>((resolve) => (arrive = resolve))
  ;(await import('../tts-ipc')).setupTtsIpc()
  const { storageDownloadsActive } = await import('../model-storage-guard')
  const event = { sender: { isDestroyed: () => false, send: () => {} } }
  const readAloud = (stopKey: string): Promise<{ dataUrl: string }> =>
    ipc.get('tts:speak')!(event, 'Hello.', 'af_heart', undefined, stopKey) as Promise<{
      dataUrl: string
    }>
  const first = expect(readAloud('first')).rejects.toThrow('aborted')
  await vi.waitFor(() => expect(fetched).toHaveLength(4))
  const waiting = expect(readAloud('waiting')).rejects.toThrow('aborted')
  ipc.get('tts:stop')!(event, 'waiting')
  ipc.get('tts:stop')!(event, 'first')
  await first
  await waiting
  // The download goes on, so the models folder must stay where it is.
  expect(storageDownloadsActive()).toBe(true)
  const next = readAloud('next')
  arrive()
  expect(samplesIn(bytesOf(await next))).toBeGreaterThan(0)
  expect(fetched).toHaveLength(4)
  expect(storageDownloadsActive()).toBe(false)
})

it('takes memory while a voice is loaded, gives it back, and speaks again after', async () => {
  writeKokoro(MODELS)
  expect(tts.ttsRuntime.footprintMB?.()).toBe(0)
  await tts.synthesize('Hello.', 'af_heart')
  expect(tts.ttsRuntime.footprintMB?.()).toBe(330)
  await tts.ttsRuntime.evict()
  expect(tts.ttsRuntime.footprintMB?.()).toBe(0)
  expect(await (await door.ogai()).loaded()).toEqual([])
  await tts.synthesize('Hello again.', 'af_heart')
})

it('speaks as Heart when a saved voice is one no engine has', async () => {
  publishExecutorch('af_heart')
  writeKokoro(MODELS)
  engines.onnx.fail('busy')
  await tts.synthesize('Hello.', 'jf_alpha')
  expect(engines.executorch.requests().at(-1)?.voice).toBe('af_heart')
})
