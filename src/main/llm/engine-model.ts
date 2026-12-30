// A chat model that an engine beside llama.cpp runs: an MLX folder or a LiteRT file. The engine API serves it, and
// chat reaches it over the same connection a model server uses.
import fs from 'node:fs'
import path from 'node:path'
import { CHAT_ENGINE_NAMES } from '@offgrid/models'
import type { EngineFormat } from '../../shared/engine-model-id'
import { GenerationFailure } from '../generation-failure'
import type { RemoteTextModelConnection } from './remote-chat-types'
import { detectThinkingDialect } from './thinking-dialect'

export interface EngineModel {
  format: EngineFormat
  /** What the engine API calls it: the folder's or the file's name. */
  name: string
  path: string
}

/** The model behind an active-model.json file, when llama.cpp is not what runs it. An MLX folder goes by its config.json. */
export function engineModelOf(primary: string): EngineModel | null {
  const name = path.basename(primary)
  if (name.endsWith('.litertlm')) return { format: 'litert', name, path: primary }
  if (name !== 'config.json') return null
  const folder = path.dirname(primary)
  return { format: 'mlx', name: path.basename(folder), path: folder }
}

const CONNECTION = 'local-engine:'

export const isEngineConnection = (remote: { id: string }): boolean =>
  remote.id.startsWith(CONNECTION)

const readJson = (file: string): Record<string, unknown> => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** An MLX folder's chat template: its own file, or in the tokenizer's settings (one, or a named list). */
function chatTemplate(folder: string): string | undefined {
  try {
    return fs.readFileSync(path.join(folder, 'chat_template.jinja'), 'utf8')
  } catch {
    const { chat_template: template } = readJson(path.join(folder, 'tokenizer_config.json'))
    return typeof template === 'string' ? template : template ? JSON.stringify(template) : undefined
  }
}

/** The context a LiteRT file is usually built for. */
const LITERT_CONTEXT = 4096

/** The context the model was made for. */
export function engineModelContext({ format, path: at }: EngineModel): number {
  if (format === 'litert') {
    const built = /(?:ekv|ctx|_h|_c)(\d{4,6})(?=[-_.])/i.exec(path.basename(at))
    return built ? Number(built[1]) : LITERT_CONTEXT
  }
  const config = readJson(path.join(at, 'config.json'))
  const text = (config.text_config as Record<string, unknown> | undefined) ?? config
  const most = text.max_position_embeddings
  return typeof most === 'number' && most > 0 ? most : Number.MAX_SAFE_INTEGER
}

/** The connection chat uses for this model. Its address is filled in when a request goes out (connectEngineModel). */
export function engineConnection(model: EngineModel): RemoteTextModelConnection {
  return {
    id: `${CONNECTION}${model.name}`,
    name: 'This computer',
    provider: 'custom',
    endpoint: '',
    model: model.name,
    apiKey: '',
    computeBackend: CHAT_ENGINE_NAMES[model.format],
    thinkingDialect:
      model.format === 'mlx' ? detectThinkingDialect(chatTemplate(model.path)) : 'enable-thinking'
  }
}

/** Whether the engine API may be holding a chat model for us. */
let held = false

/** Starts the engine API when it is not up, and fills in where it answers. */
export async function connectEngineModel(
  remote: RemoteTextModelConnection
): Promise<RemoteTextModelConnection> {
  const { engineApi } = await import('../model-server/engine-api')
  const host = await engineApi.ensure()
  if (!host?.recipes?.[remote.model]) {
    const engine = remote.computeBackend ?? 'its engine'
    throw new GenerationFailure(
      'engine_unavailable',
      `${remote.model} runs on ${engine}, which is not ready on this computer.`
    )
  }
  held = true
  return { ...remote, endpoint: `${host.url}/api/v1`, apiKey: host.key ?? '' }
}

/** Frees the memory the engine API's chat model holds. Nothing to do when chat never used it. */
export async function unloadEngineModel(): Promise<void> {
  if (!held) return
  held = false
  const { engineApi } = await import('../model-server/engine-api')
  await engineApi.unload()
}
