// A model's page, grouped by engine: the shared rule (@offgrid/models engineGroups) over what desktop knows of each
// size. GGUF sizes come from the model's own repo; MLX and LiteRT ones are the same model published for that engine.
import { bitsLabel, engineGroups, type ChatEngine, type EngineGroup } from '@offgrid/models'
import { fitLevel } from '../../../shared/model-fit'
import type { EngineVersion } from '../../../shared/engine-model-id'
import { modelFileGuidance } from './model-summary'

type Guidance = ReturnType<typeof modelFileGuidance>
type Fit = ReturnType<typeof fitLevel> | null

export interface ModelSize {
  key: string
  engine: ChatEngine
  /** What it downloads as: a GGUF file of the model's repo, or its own model id. */
  file?: string
  version?: EngineVersion
  /** "4-bit". */
  bits?: string
  /** The GGUF format's own name: it tells two sizes of the same bits apart. */
  format?: string
  sizeBytes: number
  fit: Fit
  /** A big GGUF is published in parts; all of them together. */
  partsBytes?: number
  recommended: boolean
}

export function modelSizes(
  files: readonly { fileName: string; sizeBytes: number }[],
  guidance: Guidance,
  versions: readonly EngineVersion[],
  ramGb: number | null
): ModelSize[] {
  const known = ramGb !== null && Number.isFinite(ramGb) && ramGb > 0
  return [
    ...versions.map((version) => ({
      key: version.id,
      engine: version.format,
      version,
      bits: bitsLabel(version.quant),
      sizeBytes: version.sizeBytes,
      fit: known ? fitLevel(version.sizeBytes / 1e9, ramGb) : null,
      recommended: !!version.recommended
    })),
    ...files.flatMap((file) => {
      const row = guidance.get(file.fileName)
      if (!row) return []
      return [
        {
          key: file.fileName,
          engine: 'llama' as const,
          file: file.fileName,
          bits: row.bits ? `${row.bits}-bit` : undefined,
          format: row.quant && row.quant !== 'UNKNOWN' ? row.quant : undefined,
          // A size downloads with the file that reads images, when the model has one.
          sizeBytes: (row.split ? null : row.totalBytes) ?? file.sizeBytes,
          fit: row.fit,
          ...(row.split && row.weightBytes !== null ? { partsBytes: row.weightBytes } : {}),
          recommended: row.recommended
        }
      ]
    })
  ]
}

/**
 * The sizes under each engine. Words (Small, Recommended, Best quality) go to the ones this computer runs, from the
 * recommended one; an engine with nothing to recommend lists its sizes by bits alone.
 */
export function sizeGroups(sizes: readonly ModelSize[]): EngineGroup<ModelSize>[] {
  const engineOf = {
    engine: (size: ModelSize) => size.engine,
    size: (size: ModelSize) => size.sizeBytes
  }
  const runs = (size: ModelSize): boolean =>
    size.partsBytes === undefined && (size.fit === 'ok' || size.fit === 'tight')
  return engineGroups(sizes, engineOf).map(({ engine }) => {
    const own = sizes.filter((size) => size.engine === engine)
    const usable = own.filter(runs)
    // A GGUF is recommended by precision and memory. The other engines publish a few sizes, so the first that runs will do.
    const lead =
      usable.find((size) => size.recommended) ?? (engine === 'llama' ? undefined : usable[0])
    const choices = lead
      ? engineGroups([lead, ...usable.filter((size) => size !== lead)], engineOf)[0]!.choices
      : []
    return {
      engine,
      choices,
      rest: own
        .filter((size) => !choices.some((choice) => choice.item === size))
        .sort((a, b) => a.sizeBytes - b.sizeBytes)
    }
  })
}
