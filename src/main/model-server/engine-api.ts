import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import {
  apiFirst,
  lemonadeRecipeLeads,
  lemonadeVideoFiles,
  type BackendModality,
  type EngineDevice
} from '@offgrid/models'
import { AIRequestHandle } from '../ai-request-log'
import type { AIModality } from '../../shared/ai-request-log'
import { getBackendPreference } from '../backend-preferences'
import { writeDiagnosticLog } from '../diagnostics-log'
import { dataDir, engineFolderDir, modelsDir } from '../runtime-env'
import { installedVideoPacks } from '../generated-videos/status'
import type { TransferableModel } from '../models/transferable-model'
import { askEngine, type EngineReply, type LemonadeBody, type LemonadeHost } from './lemonade-host'
import {
  engineFolder,
  extraEngineModels,
  LemonadeProcess,
  lemonadeChatOptions
} from './lemonade-process'

/** The voices that only ExecuTorch speaks, as one model of the API. */
export const KOKORO_ON_EXECUTORCH = 'kokoro-executorch'

const folder = (): ReturnType<typeof engineFolder> => engineFolder(engineFolderDir())

/** The installed models the engine API lists, and how the app starts its chat model (nothing with no chat model). */
interface InstalledModelSource {
  models: () => Promise<(TransferableModel | null)[]>
  chatArgs: () => string[]
  /** The selected chat model when an engine beside llama.cpp runs it, wherever its files are. */
  chatModel: () => { format: string; name: string; path: string } | null
}

/** The models manager hands this in when it loads. Chat runs models on this API, so nothing here imports chat. */
let installed: InstalledModelSource = {
  models: async () => [],
  chatArgs: () => [],
  chatModel: () => null
}

export function setInstalledModelSource(source: InstalledModelSource): void {
  installed = source
}

/** The app's one engine API, for the gateway and for the app's own screens. */
export const engineApi = new LemonadeProcess(
  folder,
  async () => {
    const models = await installed.models()
    const videos = installedVideoPacks().flatMap(({ name, pack }) => {
      const checkpoints = lemonadeVideoFiles(pack)
      return checkpoints ? [{ id: name, kind: 'video', files: [], checkpoints }] : []
    })
    // A video pack is listed once, with its parts named.
    const others = models.filter((model) => model !== null).filter(({ kind }) => kind !== 'video')
    const argv = installed.chatArgs()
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
    // Search models from Hugging Face, and the voices our core has no form of: other engines run these.
    const { installedEmbeddingFiles } = await import('../embedding-setup-download')
    const search = installedEmbeddingFiles().map(({ id, file }) => ({
      id,
      kind: 'embedding',
      files: [{ name: path.basename(file), path: file }]
    }))
    const { executorchVoiceFolders } = await import('../executorch-voice-folders')
    const checkpoints = executorchVoiceFolders()
    const voices = checkpoints
      ? [{ id: KOKORO_ON_EXECUTORCH, kind: 'voice', files: [], checkpoints }]
      : []
    const extra = extraEngineModels(modelsDir())
    // Files left behind when the models folder moved still run: the selected model brings its own path.
    const selected = installed.chatModel()
    const elsewhere =
      selected && !extra.some(({ id }) => id === selected.name)
        ? [
            {
              id: selected.name,
              kind: 'text',
              files: [{ name: selected.name, path: selected.path }],
              recipe: selected.format
            }
          ]
        : []
    return [...chat, ...videos, ...search, ...voices, ...extra, ...elsewhere]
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

/** Whether the API leads for this type on the chip it runs on here, as the person's setting allows. */
function leads(type: AppType): boolean {
  const device = engineApi.chip as EngineDevice | undefined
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
  /** The app's own engine is the same program on the same chip, started anew each time: the API's
   *  running copy leads wherever the model is, measured device or not. */
  sameEngine?: boolean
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
  if (!work.allowed || !(work.sameEngine || leads(type))) return work.own()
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
    if (host && model && (work.sameEngine || lemonadeRecipeLeads(host.recipes?.[model]))) {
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
