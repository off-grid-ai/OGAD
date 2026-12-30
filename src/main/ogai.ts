// Everything AI in this app goes through one call: ogai().run({ type, model, input }). OGAI-E picks the engine and
// the chip, loads the model, runs it and frees it. This file only starts it and says where our engines are.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import { Ogai } from '@ogai/sdk'
import { serve, type RunningServer } from 'ogai-e'
import { writeDiagnosticLog } from './diagnostics-log'
import { shareMlx } from './llm/share-mlx'
import { engineAnswered, enginesRoot, leaveFailedEngine } from './engine-record'
import { dataDir, ogaiEngineDir, SHIPPED_ENGINE_PINS } from './runtime-env'
import { ffmpegBin } from './transcription/bin-resolution'

interface Started {
  server: RunningServer
  client: Ogai
  apiKey: string
  engineDir: string
  answered?: boolean
  /** The NVIDIA engines it started with. */
  nvidia: string
}

/** An NVIDIA engine from the performance pack the person downloaded: chat's, Whisper's, or the picture one. */
function nvidiaEngine(name: 'llama' | 'whisper' | 'sd'): string | undefined {
  const pack = process.env.OFFGRID_PERFORMANCE_PACK_BIN
  if (!pack) return undefined
  const program = path.join(
    pack,
    `${name}-cuda`,
    `${name}-server${process.platform === 'win32' ? '.exe' : ''}`
  )
  return existsSync(program) ? program : undefined
}

function nvidiaPrograms(): Record<string, Record<string, string>> {
  const programs: Record<string, Record<string, string>> = {}
  for (const name of ['llama', 'whisper', 'sd'] as const) {
    const cuda = nvidiaEngine(name)
    if (cuda) programs[name] = { cuda }
  }
  return programs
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

/** What the Intel NPU compiled for an earlier version of the app, minutes for each model, goes where OGAI-E looks. */
function keepNpuCompiles(to: string): void {
  const from = path.join(dataDir(), 'engine-cache', 'openvino')
  if (!existsSync(from) || existsSync(to)) return
  try {
    mkdirSync(path.dirname(to), { recursive: true })
    renameSync(from, to)
  } catch (error) {
    // Without it the NPU compiles each model once more.
    console.warn('[ogai] the compiled NPU models could not be moved:', error)
  }
}

async function start(): Promise<Started> {
  // Two servers would write to one folder.
  await stopping
  const engineDir = ogaiEngineDir()
  if (!engineDir) throw new Error('This build has no OGAI-E engines in it.')
  const apiKey = randomBytes(24).toString('hex')
  const programs = nvidiaPrograms()
  const home = path.join(dataDir(), 'ogai-e')
  if (process.platform === 'darwin')
    shareMlx(path.join(dataDir(), 'engine', 'cache'), path.join(home, 'lemonade', 'cache'))
  keepNpuCompiles(path.join(home, 'lemonade', 'cache', 'openvino'))
  const server = await serve({
    engineDir,
    home,
    port: 0,
    apiKey,
    vllm: 'off',
    programs,
    ffmpeg: ffmpegBin() ?? undefined,
    log: (line) => writeDiagnosticLog('engine', 'ogai_e', { line })
  })
  up = {
    server,
    client: new Ogai({ baseURL: server.url, apiKey }),
    apiKey,
    engineDir,
    nvidia: JSON.stringify(programs)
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
  if (up.nvidia !== JSON.stringify(nvidiaPrograms()) || up.engineDir !== ogaiEngineDir())
    await stopOgai()
}

/** The SDK, started on first use. A failed start is tried again by the next caller. */
export const ogai = async (): Promise<Ogai> => (await started()).client

/** Where it answers over HTTP, for the app's own local API to pass requests on. */
export async function ogaiAddress(): Promise<{ url: string; key: string }> {
  const { server, apiKey } = await started()
  return { url: server.url, key: apiKey }
}

/** Frees every model and stops the engines, when the app quits. */
export async function stopOgai(): Promise<void> {
  const was = running
  running = null
  up = null
  const stopped = was?.catch(() => undefined).then((it) => it?.server.stop())
  if (stopped) stopping = Promise.allSettled([stopping, stopped])
  await stopped
}
