// A chat model saved for an engine beside llama.cpp goes by where it is published: `mlx:<repo>` for an MLX folder,
// `litert:<repo>/<file>` for a LiteRT file. The id alone finds it again, after a restart too.

import type { ChatEngine } from '@offgrid/models'

export type EngineFormat = Exclude<ChatEngine, 'llama'>

export interface EngineModelSource {
  format: EngineFormat
  repoId: string
  /** The .litertlm file's name. */
  name?: string
}

export function engineModelId(model: {
  format: EngineFormat
  repoId: string
  name: string
}): string {
  return model.format === 'mlx' ? `mlx:${model.repoId}` : `litert:${model.repoId}/${model.name}`
}

export function engineModelSource(id: string): EngineModelSource | null {
  const mlx = /^mlx:([\w.-]+\/[\w.-]+)$/.exec(id)
  if (mlx) return { format: 'mlx', repoId: mlx[1]! }
  const litert = /^litert:([\w.-]+\/[\w.-]+)\/([\w.+-]+\.litertlm)$/.exec(id)
  return litert ? { format: 'litert', repoId: litert[1]!, name: litert[2]! } : null
}

/** The engine a chat model on this computer runs on, or null for a model of another kind or another computer. */
export function chatEngineOfModel(model: {
  id: string
  kind?: string
  remoteServerId?: string
  files?: readonly { name: string }[]
}): ChatEngine | null {
  const source = engineModelSource(model.id)
  if (source) return source.format
  if (model.remoteServerId || (model.kind !== 'text' && model.kind !== 'vision')) return null
  return model.files?.some((file) => /\.gguf$/i.test(file.name)) ? 'llama' : null
}

/** The same model for another engine of this computer. */
export interface EngineVersion {
  id: string
  format: EngineFormat
  org: string
  /** The model's name for a person. */
  name: string
  /** "4-bit", "INT8". */
  quant?: string
  sizeBytes: number
  /** This download can look at pictures. An engine's copy can leave that part out. */
  readsImages?: boolean
  /** The one of its engine to offer first. */
  recommended?: boolean
}
