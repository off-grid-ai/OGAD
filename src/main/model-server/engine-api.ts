import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import {
  apiFirst,
  lemonadeVideoFiles,
  type BackendModality,
  type EngineDevice
} from '@offgrid/models'
import { AIRequestHandle } from '../ai-request-log'
import type { AIModality } from '../../shared/ai-request-log'
import { getBackendPreference } from '../backend-preferences'
import { writeDiagnosticLog } from '../diagnostics-log'
import { llm } from '../llm'
import { dataDir, resourceFile } from '../runtime-env'
import { installedVideoPacks } from '../generated-videos/status'
import { askEngine, type EngineReply, type LemonadeBody, type LemonadeHost } from './lemonade-host'
import { engineFolder, LemonadeProcess, lemonadeChatOptions } from './lemonade-process'

const folder = (): ReturnType<typeof engineFolder> =>
  engineFolder(process.env.OFFGRID_ENGINE_FOLDER ?? resourceFile('engine'))

/** The app's one engine API, for the gateway and for the app's own screens. */
export const engineApi = new LemonadeProcess(
  folder,
  async () => {
    const { getTransferableModel, listInstalled } = await import('../models-manager')
    const models = await Promise.all((await listInstalled()).map((id) => getTransferableModel(id)))
    const videos = installedVideoPacks().flatMap(({ name, pack }) => {
      const checkpoints = lemonadeVideoFiles(pack)
      return checkpoints ? [{ id: name, kind: 'video', files: [], checkpoints }] : []
    })
    // A video pack is listed once, with its parts named.
    const others = models.filter((model) => model !== null).filter(({ kind }) => kind !== 'video')
    const argv = llm.hasTextModel() ? llm.launchArgs() : []
    const chat = others.map((model) =>
      argv.length && (model.kind === 'text' || model.kind === 'vision')
        ? {
            ...model,
            options: lemonadeChatOptions(
              argv,
              model.files.some((file) => file.path === argv[1])
            )
          }
        : model
    )
    return [...chat, ...videos]
  },
  () => path.join(dataDir(), 'engine')
)

const appEnginesOnly = new AsyncLocalStorage<true>()

/** Run `fn` on the engines the app ships: the API was already tried, or the caller chose another engine. */
export function onAppEngines<T>(fn: () => T): T {
  return appEnginesOnly.run(true, fn)
}

/** Whether a request started here may use the API. Read it before queueing: a queue runs work elsewhere. */
export const mayUseEngineApi = (): boolean => appEnginesOnly.getStore() !== true

type AppType = 'embed' | 'stt' | 'tts'
const USED_BY: Record<AppType, { setting: BackendModality; log: AIModality }> = {
  embed: { setting: 'embeddings', log: 'embedding' },
  stt: { setting: 'stt', log: 'stt' },
  tts: { setting: 'tts', log: 'tts' }
}

/** Whether the API leads for this type on the chip its engines were built for, as the person's setting allows. */
function leads(type: AppType): boolean {
  const device = folder()?.backend as EngineDevice | undefined
  if (!device || !apiFirst(type, device)) return false
  const setting = getBackendPreference(USED_BY[type].setting)
  return setting === 'auto' || setting === device
}

/** Start the API in the background, so the first request finds it ready. */
export function startEngineApi(): void {
  if (!folder()) return
  engineApi.ensure().catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    writeDiagnosticLog('engine', 'start_failed', { reason }, 'error')
  })
}

let lastNote = ''
/** Log once per kind of work and reason: indexing asks thousands of times. */
function noteNotRunning(type: AppType): void {
  const reason = engineApi.notRunningBecause
  if (lastNote === type + reason) return
  lastNote = type + reason
  writeDiagnosticLog('engine', 'takeover', { type, model: '', reason }, 'warn')
}

interface EngineWork<T> {
  type: AppType
  /** False when mayUseEngineApi() said no where the request began. */
  allowed: boolean
  /** The model by its id, or by the file the app would load. */
  model: { id: string } | { file: string }
  body: (model: string) => Promise<LemonadeBody> | LemonadeBody
  read: (reply: EngineReply) => Promise<T> | T
  /** The app's own engine: used when the API does not lead, and when it fails. */
  own: () => Promise<T>
  signal?: AbortSignal
}

/** One piece of the app's own work on the API where it leads, else on the app's engine. A takeover is
 *  kept in the request log with its reason, never silent. */
export async function onEngineApi<T>(work: EngineWork<T>): Promise<T> {
  const { type, signal } = work
  if (!work.allowed || !leads(type)) return work.own()
  let model: string | undefined
  let host: LemonadeHost | undefined
  if (!engineApi.running) {
    // Nobody waits for it to start: the app's engine does this one, and the log says why.
    startEngineApi()
    noteNotRunning(type)
    return work.own()
  }
  try {
    host = await engineApi.ensure()
    const files = host?.ours ?? {}
    const wanted = work.model
    model = Object.keys(files).find((id) =>
      'id' in wanted ? id === wanted.id : files[id] === wanted.file
    )
    if (host && model) {
      return await work.read(await askEngine(host, type, model, await work.body(model), signal))
    }
  } catch (error) {
    signal?.throwIfAborted()
    const reason = error instanceof Error ? error.message : String(error)
    writeDiagnosticLog('engine', 'takeover', { type, model: model ?? '', reason }, 'warn')
    new AIRequestHandle({
      modality: USED_BY[type].log,
      source: 'One engine attempt',
      model,
      countAsGeneration: false
    }).finish(undefined, new Error(reason))
  }
  return work.own()
}
