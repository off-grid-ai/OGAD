// Everything AI in this app goes through one call: ogai().run({ type, model, input }). OGAI-E picks the engine and
// the chip, loads the model, runs it and frees it. This file only starts it and says where our engines are.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import { Ogai } from '@ogai/sdk'
import {
  kevRunsHere,
  kevToFetch,
  serve,
  type KevSource,
  type MlxChoice,
  type RunningServer
} from 'ogai-e'
import { writeDiagnosticLog } from './diagnostics-log'
import { shareMlx } from './llm/share-mlx'
import { engineAnswered, enginesRoot, leaveFailedEngine } from './engine-record'
import { keptKevRuntimes } from './performance-pack'
import { binRoots, dataDir, modelsDir, ogaiEngineDir, SHIPPED_ENGINE_PINS } from './runtime-env'
import { ffmpegBin } from './transcription/bin-resolution'

interface Started {
  server: RunningServer
  client: Ogai
  apiKey: string
  engineDir: string
  answered?: boolean
  /** The engines it started with that came from outside its own folder. */
  added: string
}

/** An NVIDIA engine from the performance pack the person downloaded: chat's, Whisper's, or the picture one. */
function nvidiaEngine(name: 'llama' | 'whisper' | 'sd'): string | undefined {
  const pack = process.env.OFFGRID_PERFORMANCE_PACK_BIN
  if (!pack) return undefined
  const server = `${name}-server${process.platform === 'win32' ? '.exe' : ''}`
  // The Windows pack keeps Whisper for NVIDIA in a folder without the suffix.
  const folders = name === 'whisper' ? ['whisper-cuda', 'whisper'] : [`${name}-cuda`]
  return folders.map((folder) => path.join(pack, folder, server)).find((at) => existsSync(at))
}

/** The NVIDIA engines OGAI-E is given, by engine and chip. */
export function nvidiaPrograms(): Record<string, Record<string, string>> {
  const programs: Record<string, Record<string, string>> = {}
  for (const name of ['llama', 'whisper', 'sd'] as const) {
    const cuda = nvidiaEngine(name)
    if (cuda) programs[name] = { cuda }
  }
  return programs
}

/** Kev's Python, where a performance pack or a developer's own copy has it. Without one OGAI-E uses its own. */
function kevSource(): KevSource {
  const python = process.platform === 'win32' ? ['python.exe'] : ['bin', 'python3']
  const places = [
    ...binRoots().map((root) => path.join(root, 'kev-runtime', 'python', ...python)),
    ...keptKevRuntimes().map((folder) => path.join(folder, 'python', ...python)),
    path.join(path.dirname(modelsDir()), 'decision-models/kev-source/.venv/bin/python')
  ]
  return { python: places.find((at) => existsSync(at)), runtimes: process.env.OFFGRID_KEV_RUNTIMES }
}

/** The engines from outside OGAI-E's folder. */
const addedEngines = (): { programs: Record<string, Record<string, string>>; kev: KevSource } => ({
  programs: nvidiaPrograms(),
  kev: kevSource()
})

const homeDir = (): string => path.join(dataDir(), 'ogai-e')

/** Whether Kev models run on this computer. */
export function kevSupported(): boolean {
  const engines = ogaiEngineDir()
  return engines !== null && kevRunsHere(engines, kevSource())
}

/** How many bytes the first Kev model still has to bring besides its own files. */
export function kevStillToFetch(): number {
  const engines = ogaiEngineDir()
  if (!engines) return 0
  keepKevRuntime()
  return kevToFetch(engines, homeDir(), kevSource())
}

/** What the app calls each chip OGAI-E names. */
const CHIP_NAMES: Record<string, string> = {
  cuda: 'CUDA',
  vulkan: 'Vulkan',
  metal: 'Metal',
  'intel-npu': 'Intel NPU',
  cpu: 'CPU'
}
export const chipName = (device: string): string => CHIP_NAMES[device] ?? device

let running: Promise<Started> | null = null
let stopping: Promise<unknown> = Promise.resolve()
let up: Started | null = null

/** What an earlier version of the app made or fetched goes where OGAI-E looks. Without it, it is made or fetched again. */
function moveOnce(from: string, to: string): void {
  if (!existsSync(from) || existsSync(to)) return
  try {
    mkdirSync(path.dirname(to), { recursive: true })
    renameSync(from, to)
  } catch (error) {
    console.warn(`[ogai] ${from} could not be moved:`, error)
  }
}

/** What the Intel NPU compiled, minutes for each model. */
const keepNpuCompiles = (to: string): void =>
  moveOnce(path.join(dataDir(), 'engine-cache', 'openvino'), to)

/** The Python that Kev models run on, 235 MB on a Mac. */
const keepKevRuntime = (): void =>
  moveOnce(path.join(dataDir(), 'kev-runtime'), path.join(homeDir(), 'kev-runtime'))

let mlxKnown: () => Promise<MlxChoice[]> = async () => []

/** Where to read what this Mac measured before OGAI-E did. The app says so as it opens, since finding a model's files
 *  needs parts of the app that themselves need this one. */
export function takeMeasuredMlxFrom(read: () => Promise<MlxChoice[]>): void {
  mlxKnown = read
}

async function start(): Promise<Started> {
  // Two servers would write to one folder.
  await stopping
  const engineDir = ogaiEngineDir()
  if (!engineDir) throw new Error('This build has no OGAI-E engines in it.')
  const apiKey = randomBytes(24).toString('hex')
  const added = addedEngines()
  const home = homeDir()
  if (process.platform === 'darwin')
    shareMlx(path.join(dataDir(), 'engine', 'cache'), path.join(home, 'lemonade', 'cache'))
  keepNpuCompiles(path.join(home, 'lemonade', 'cache', 'openvino'))
  keepKevRuntime()
  const server = await serve({
    engineDir,
    home,
    port: 0,
    apiKey,
    vllm: 'off',
    ...added,
    mlxKnown: await mlxKnown(),
    ffmpeg: ffmpegBin() ?? undefined,
    log: (line) => writeDiagnosticLog('engine', 'ogai_e', { line })
  })
  up = {
    server,
    client: new Ogai({ baseURL: server.url, apiKey }),
    apiKey,
    engineDir,
    added: JSON.stringify(added)
  }
  return up
}

/** Whether its engines are up. False before the first use, and after they stop on their own. */
export const ogaiRunning = (): boolean => up?.server.lemonade.running === true

async function started(): Promise<Started> {
  if (up && !ogaiRunning()) await stopOgai()
  running ??= startOnGoodEngines().catch((error: unknown) => {
    running = null
    throw error
  })
  return running
}

/** New engines that won't even start are left for the ones before them. */
async function startOnGoodEngines(): Promise<Started> {
  const engineDir = ogaiEngineDir()
  try {
    return await start()
  } catch (error) {
    if (!engineDir || !leaveEngines(engineDir, error)) throw error
    return start()
  }
}

function leaveEngines(engineDir: string, why: unknown): boolean {
  const left = leaveFailedEngine(enginesRoot(dataDir()), engineDir, SHIPPED_ENGINE_PINS)
  if (left) console.error(`[ogai] ${engineDir} failed before its first answer, so it is left:`, why)
  return left
}

/** The engines in use have answered a person: a failure after this is not because they are new. */
export function enginesAnswered(): void {
  if (!up || up.answered) return
  up.answered = true
  engineAnswered(enginesRoot(dataDir()), up.engineDir)
}

/** Goes back from new engines that failed before their first answer. True when the next load runs on others. */
export async function leaveNewEngines(why: string): Promise<boolean> {
  if (!up || !leaveEngines(up.engineDir, why)) return false
  await useCurrentEngines()
  return true
}

/** Starts it again if the engines on this computer changed since: a performance pack that arrived or went. Asked before
 *  a chat model loads or a picture is made. While anything runs, a picture or a transcription, the engines stay as they
 *  are: the load goes
 *  ahead on them, and a later one gets the new ones. */
export async function useCurrentEngines(): Promise<void> {
  if (!up || up.server.gateway.busy) return
  if (up.added !== JSON.stringify(addedEngines()) || up.engineDir !== ogaiEngineDir())
    await stopOgai()
}

/** The SDK, started on first use. A failed start is tried again by the next caller. */
export const ogai = async (): Promise<Ogai> => (await started()).client

/** Where it answers over HTTP, for the app's own local API to pass requests on. */
export async function ogaiAddress(): Promise<{ url: string; key: string }> {
  const { server, apiKey } = await started()
  return { url: server.url, key: apiKey }
}

/** Another program on its API may still be waiting for an answer when it stops. */
const FINISH_WITHIN_MS = 1_000

/** Frees every model and stops the engines, when the app quits. */
export async function stopOgai(): Promise<void> {
  const was = running
  running = null
  up = null
  const stopped = was
    ?.catch(() => undefined)
    .then((it) => it?.server.stop({ finishWithinMs: FINISH_WITHIN_MS }))
  if (stopped) stopping = Promise.allSettled([stopping, stopped])
  await stopped
}
