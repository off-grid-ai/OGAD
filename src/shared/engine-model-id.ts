// A chat model saved for an engine beside llama.cpp goes by where it is published: `mlx:<repo>` for an MLX folder,
// `litert:<repo>/<file>` for a LiteRT file. The id alone finds it again, after a restart too.

export type EngineFormat = 'mlx' | 'litert'

export const ENGINE_NAMES: Record<EngineFormat, string> = { mlx: 'MLX', litert: 'LiteRT' }

export interface EngineModelSource {
  format: EngineFormat
  repoId: string
  /** The .litertlm file's name. */
  name?: string
}

export function engineModelId(model: { format: EngineFormat; repoId: string; name: string }): string {
  return model.format === 'mlx' ? `mlx:${model.repoId}` : `litert:${model.repoId}/${model.name}`
}

export function engineModelSource(id: string): EngineModelSource | null {
  const mlx = /^mlx:([\w.-]+\/[\w.-]+)$/.exec(id)
  if (mlx) return { format: 'mlx', repoId: mlx[1]! }
  const litert = /^litert:([\w.-]+\/[\w.-]+)\/([\w.+-]+\.litertlm)$/.exec(id)
  return litert ? { format: 'litert', repoId: litert[1]!, name: litert[2]! } : null
}

/** One row of a model's page: the same model for another engine of this computer. */
export interface EngineVersion {
  id: string
  format: EngineFormat
  org: string
  name: string
  /** "4-bit", "INT8". */
  quant?: string
  sizeBytes: number
  /** The one of its engine to offer first. */
  recommended?: boolean
}

/** One version of each engine leads the page; the rest wait under All files, as the other sizes do. */
export function shownVersions(versions: EngineVersion[], all: boolean): EngineVersion[] {
  if (all) return versions
  return (Object.keys(ENGINE_NAMES) as EngineFormat[]).flatMap((format) => {
    const same = versions.filter((version) => version.format === format)
    const lead = same.find((version) => version.recommended) ?? same[0]
    return lead ? [lead] : []
  })
}
