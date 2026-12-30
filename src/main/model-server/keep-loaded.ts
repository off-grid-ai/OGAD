// "Keep several models loaded": the chat models the person picked stay in memory together, each on its own engine through
// OGAI-E. OGAI-E plans how they fit; this remembers the choice, loads them and brings one back when it stops.
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { TogetherPlan } from '@ogai/sdk'
import type {
  KeepLoadedCandidateContract,
  KeepLoadedModelStatusContract,
  KeepLoadedStateContract
} from '../../shared/ipc-contracts'
import { getSetting, saveSetting } from '../database'
import { listOnOgai, OgaiServer, type ChatModelFiles, type LoadedAt } from '../llm/ogai-server'
import { resolveModelReference } from '../model-paths'
import { chipName, ogai } from '../ogai'
import { ogaiEngineDir } from '../runtime-env'
import { UpstreamLimiter } from './upstream-limiter'

const SETTING = 'gatewayKeptModels'
/** Its name for OGAI-E, so that the chat screen's own copy of the same model comes and goes without it. */
const ROLE = 'kept'
/** Times a model that stops by itself is brought back before it stays down until the next change. */
const MAX_RESTARTS = 3
const RESTART_DELAY_MS = 5_000
const NOTHING: TogetherPlan = {
  fits: true,
  models: [],
  gpu: { used_gb: 0, budget_gb: 0 },
  ram: { used_gb: 0, budget_gb: 0 },
  threads: 0
}

interface Kept {
  server: OgaiServer
  status: KeepLoadedModelStatusContract['status']
  context: number | null
  /** The chip it runs on, as the app names it. */
  backend: string
  restarts: number
}

let kept = new Map<string, Kept>()
/** Moves on with every change, so what was still loading for the set before ends quietly. */
let generation = 0
let state: KeepLoadedStateContract['router']['state'] = 'off'
let message: string | null = null
/** The engines the kept models were loaded on. A newer release waits until the person restarts them. */
let launchedWith: string | null = null
let engineUpdateReady = false
const limiters = new Map<string, UpstreamLimiter>()

/** The saved set of models to keep loaded. */
export function keptModelIds(): string[] {
  const saved = getSetting<unknown>(SETTING, [])
  return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
}

/** Whether a request for this model goes to its kept engine. Until it has loaded, the gateway serves it as any other. */
export function keepLoadedServes(modelId: string): boolean {
  return kept.get(modelId)?.status === 'loaded'
}

/** The context window a kept model runs with, or null when it is not one. */
export function keepLoadedContextLength(modelId: string): number | null {
  return kept.get(modelId)?.context ?? null
}

/** Where a kept model answers, or null while it is not in memory. */
export async function keepLoadedAt(
  modelId: string
): Promise<(Required<LoadedAt> & { backend: string }) | null> {
  const one = kept.get(modelId)
  const at = await one?.server.address()
  return one && at ? { ...at, id: modelId, backend: one.backend } : null
}

/** One request at a time per kept model (each runs one chat); extras wait their turn. */
export function keepLoadedLimiter(modelId: string): UpstreamLimiter {
  let limiter = limiters.get(modelId)
  if (!limiter) {
    limiter = new UpstreamLimiter(modelId, 1)
    limiters.set(modelId, limiter)
  }
  return limiter
}

/** The files of each model that is installed. */
async function filesOf(ids: string[]): Promise<Map<string, ChatModelFiles>> {
  const { resolveChatModelFiles } = await import('../models-manager')
  const files = new Map<string, ChatModelFiles>()
  for (const id of ids) {
    const resolved = await resolveChatModelFiles(id)
    if ('error' in resolved) continue
    const { primary, mmproj } = resolved.files
    const projector = mmproj ? existing(mmproj) : undefined
    const main = existing(primary)
    if (main) files.set(id, { path: main, ...(projector ? { projector } : {}) })
  }
  return files
}

function existing(reference: string): string | undefined {
  const file = resolveModelReference(reference)
  return path.isAbsolute(file) && existsSync(file) ? file : undefined
}

/** How these models fit together on this computer, named as the app names them. Loads nothing. */
async function planOf(files: Map<string, ChatModelFiles>): Promise<TogetherPlan> {
  if (!files.size) return NOTHING
  const ai = await ogai()
  const names = new Map<string, string>()
  for (const [id, its] of files) names.set(await listOnOgai(ai, its, ROLE), id)
  const plan = await ai.planTogether([...names.keys()])
  return {
    ...plan,
    models: plan.models.map((one) => ({ ...one, model: names.get(one.model) ?? one.model }))
  }
}

/** Load the saved set. An empty set, or one that does not fit, loads nothing, and the gateway serves every model as
 *  it does without one. */
export async function applyKeepLoaded(): Promise<void> {
  const mine = await freeKept()
  message = null
  engineUpdateReady = false
  const ids = keptModelIds()
  if (!ids.length) {
    state = 'off'
    return
  }
  state = 'starting'
  try {
    const files = await filesOf(ids)
    const plan = await planOf(files)
    if (mine !== generation) return
    if (!files.size) throw new Error('None of the chosen models is installed.')
    if (!plan.fits) throw new Error(plan.message)
    launchedWith = ogaiEngineDir()
    for (const { model: id } of plan.models) kept.set(id, keptModel(id))
    // One at a time: each one finds the memory the one before it left.
    for (const { model: id, settings } of plan.models) {
      await load(id, files.get(id)!, settings, mine)
      if (mine !== generation) return
    }
    const all = [...kept.values()]
    if (all.some(({ status }) => status === 'loaded')) state = 'running'
    else {
      const [reason] = all.flatMap(({ server }) => server.loadFailure()?.reason ?? [])
      throw new Error(reason ?? 'The kept models did not load.')
    }
  } catch (error) {
    if (mine !== generation) return
    state = 'error'
    message = error instanceof Error ? error.message : String(error)
    console.error('[keep-loaded]', message)
  }
}

type LoadSettings = TogetherPlan['models'][number]['settings']
/** How each kept model was loaded, to bring it back the same way. */
const loads = new Map<string, { files: ChatModelFiles; settings: LoadSettings; mine: number }>()

function keptModel(id: string): Kept {
  const server = new OgaiServer(
    {
      stopped: ({ failure }) => broughtDown(id, failure?.reason ?? 'It stopped by itself.'),
      deviceFault: () => {},
      changed: () => {}
    },
    ROLE
  )
  return { server, status: 'loading', context: null, backend: 'Unknown', restarts: 0 }
}

async function load(
  id: string,
  files: ChatModelFiles,
  settings: LoadSettings,
  mine: number
): Promise<void> {
  const one = kept.get(id)
  if (!one || mine !== generation) return
  loads.set(id, { files, settings, mine })
  one.status = 'loading'
  const loaded = await one.server.start(files, settings)
  if (mine !== generation) return
  one.status = loaded ? 'loaded' : 'failed'
  one.context = loaded ? (settings.context ?? null) : null
  if (loaded) one.backend = chipName(loaded.device)
  else message = one.server.loadFailure()?.reason ?? 'A kept model did not load.'
}

function broughtDown(id: string, reason: string): void {
  const one = kept.get(id)
  const last = loads.get(id)
  if (!one || !last || last.mine !== generation) return
  message = reason
  console.error(`[keep-loaded] ${id} stopped: ${reason}`)
  if (one.restarts >= MAX_RESTARTS) {
    one.status = 'failed'
    return
  }
  one.restarts += 1
  one.status = 'loading'
  setTimeout(() => void load(id, last.files, last.settings, last.mine), RESTART_DELAY_MS)
}

/** Lets go of every kept model. Answers with the generation the caller now works in. */
async function freeKept(): Promise<number> {
  const mine = ++generation
  const leaving = [...kept.values()]
  kept = new Map()
  loads.clear()
  launchedWith = null
  await Promise.all(leaving.map(({ server }) => server.terminate()))
  return mine
}

/** Save the set to keep loaded and load it. */
export async function setKeptModels(ids: string[]): Promise<KeepLoadedStateContract> {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string'))
    throw new Error('Pick models by id.')
  saveSetting(SETTING, [...new Set(ids)])
  return restartKeepLoaded()
}

/** The gateway is stopping. */
export function shutdownKeepLoaded(): void {
  void freeKept()
  state = 'off'
}

/** The engines changed. The kept models keep answering on the ones they have: the person restarts them when it suits
 *  them, as with an app update. Returns whether an update is now waiting. */
export function keepLoadedEnginesChanged(): boolean {
  if (state === 'off' || launchedWith === null) return false
  engineUpdateReady = ogaiEngineDir() !== launchedWith
  return engineUpdateReady
}

/** Whether newer engines wait for the kept models (cheap: no plan, no probe). */
export function keepLoadedEngineUpdateReady(): boolean {
  return engineUpdateReady
}

/** Load the kept models again, on the newest engines, at the person's request. */
export async function restartKeepLoaded(): Promise<KeepLoadedStateContract> {
  await applyKeepLoaded()
  return keepLoadedState()
}

/** The installed chat models the person may keep loaded. */
async function candidates(): Promise<KeepLoadedCandidateContract[]> {
  const { getCatalog, listInstalled, displayModelName } = await import('../models-manager')
  const installed = new Set(await listInstalled())
  const catalog = (await getCatalog()).models as {
    id: string
    kind: string
    name?: string
    remoteServerId?: string
  }[]
  return catalog
    .filter(
      (model) =>
        !model.remoteServerId &&
        (model.kind === 'text' || model.kind === 'vision') &&
        installed.has(model.id)
    )
    .map((model) => ({ id: model.id, name: displayModelName(model.id) ?? model.name ?? model.id }))
}

/** What the Gateway screen shows: the saved set, its plan and each model's state. */
export async function keepLoadedState(ids = keptModelIds()): Promise<KeepLoadedStateContract> {
  const [available, plan] = await Promise.all([candidates(), filesOf(ids).then(planOf)])
  return {
    selected: keptModelIds(),
    candidates: available,
    plan,
    router: { state, message, engineUpdateReady },
    models: ids.map((id) => ({ id, status: kept.get(id)?.status ?? 'unloaded' }))
  }
}
