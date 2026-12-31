// Which copy of a chat model /v1/run uses. One that only another engine runs (MLX, LiteRT, ANEMLL) goes to OGAI-E
// whole. One that is here as a GGUF and as an MLX folder goes to whichever OGAI-E found faster on this Mac.
import path from 'node:path'
import type { Ogai } from '@ogai/sdk'
import { writeDiagnosticLog } from '../diagnostics-log'
import { llm } from '../llm'
import { installedChatFiles } from '../llm/chat-files'
import {
  extraEngineModels,
  hasExtraEngine,
  type ExtraEngineModel
} from '../llm/extra-engine-models'
import { listOnOgai } from '../llm/ogai-server'
import { ogai } from '../ogai'
import { mlxEngineStatus } from './mlx-engine'

export interface ChatCopies {
  /** The model OGAI-E runs whole. Without one the app's own chat runs the GGUF. */
  whole?: string
  /** The app's id of the GGUF copy, when the model has one. */
  gguf?: string
  /** Called after a good reply from the GGUF: OGAI-E times the pair, once, when nothing is known of it yet. */
  replied?: () => void
}

/** The models folder's, and the selected one wherever its files are: it may be left behind when the folder moved. */
function extraModels(): ExtraEngineModel[] {
  const found = extraEngineModels(llm.getModelsDir())
  const selected = llm.engineModel()
  if (!selected || found.some(({ id }) => id === selected.name)) return found
  return [...found, { id: selected.name, path: selected.path, recipe: selected.format }]
}

const listExtra = (
  ai: Ogai,
  { id, path: checkpoint, recipe }: ExtraEngineModel
): Promise<unknown> => ai.pull(id, { recipe, checkpoint })

/** The installed GGUF chat models, or the one asked for, by the name each has in OGAI-E. */
async function listGgufs(ai: Ogai, only?: string): Promise<Map<string, string>> {
  const { displayModelName, listInstalled } = await import('../models-manager')
  const listed = new Map<string, string>()
  for (const id of only === undefined ? await listInstalled() : [only]) {
    const files = await installedChatFiles(id).catch(() => null)
    if (!files?.path.endsWith('.gguf')) continue
    // Its catalog name and its repo's: either may be the one its MLX copy shares.
    const names = [displayModelName(id) ?? id, path.posix.basename(id.replace(/^local:/, ''))]
    listed.set(await listOnOgai(ai, files, '', names), id)
  }
  return listed
}

/** Which copies there are must never stand in the way of the app's own chat: when it can't be found out, there are none. */
export async function chatCopies(model: string): Promise<ChatCopies> {
  try {
    return await findCopies(model)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    writeDiagnosticLog('engine', 'chat_copies_failed', { model, reason }, 'warn')
    return {}
  }
}

async function findCopies(model: string): Promise<ChatCopies> {
  if (!model) return {}
  const extra = extraModels()
  const asked = extra.find(({ id }) => id === model)
  if (asked && asked.recipe !== 'mlx') {
    if (!hasExtraEngine(asked.recipe)) return {}
    await listExtra(await ogai(), asked)
    return { whole: model }
  }
  const folders = extra.filter(({ recipe }) => recipe === 'mlx')
  if (!folders.length || (await mlxEngineStatus())?.state !== 'installed') return {}
  const ai = await ogai()
  await Promise.all(folders.map((folder) => listExtra(ai, folder)))
  const ggufs = await listGgufs(ai, asked ? undefined : model)
  const listed = asked ? model : [...ggufs.keys()][0]
  if (listed === undefined) return {}
  const found = await ai.copyToRun(listed)
  const gguf = found.gguf === undefined ? undefined : ggufs.get(found.gguf)
  if (folders.some(({ id }) => id === found.model)) return { whole: found.model, gguf }
  return {
    gguf,
    ...(found.mlx
      ? { replied: () => void ai.copyToRun(listed, { time: true }).catch(() => {}) }
      : {})
  }
}
