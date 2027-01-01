// A chat model that an engine beside llama.cpp runs: an MLX folder or a LiteRT file. The engine API serves it, and
// chat reaches it over the same connection a model server uses.
import fs from 'node:fs'
import path from 'node:path'
import { modelContext } from 'ogai-e'
import { CHAT_ENGINE_NAMES } from '@offgrid/models'
import type { EngineFormat } from '../../shared/engine-model-id'
import type { RemoteTextModelConnection } from './remote-chat-types'
import { detectThinkingDialect } from 'ogai-e'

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

/** The context the model was made for. */
export const engineModelContext = (model: EngineModel): number =>
  modelContext(model.path) ?? Number.MAX_SAFE_INTEGER

/** The connection chat uses for this model. It has no address: OGAI-E is asked for it by name. */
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

/** What the model takes on disk, in bytes: the LiteRT file, or everything in an MLX folder. */
export function engineModelBytes({ format, path: at }: EngineModel): number {
  try {
    if (format === 'litert') return fs.statSync(at).size
    return fs
      .readdirSync(at, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .reduce((total, { name }) => total + fs.statSync(path.join(at, name)).size, 0)
  } catch {
    return 0
  }
}
