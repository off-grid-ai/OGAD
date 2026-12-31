// A model's page, grouped by engine: the shared rule (@offgrid/models engineGroups) over what desktop knows of each
// size. GGUF sizes come from the model's own repo; MLX and LiteRT ones are the same model published for that engine.
import {
  bitsLabel,
  engineGroups,
  engineStickers,
  openingEngine,
  type ChatEngine,
  type EngineGroup,
  type EngineSticker
} from '@offgrid/models'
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
  /** This download can look at pictures; undefined when we can't tell. */
  readsPhotos?: boolean
  fit: Fit
  /** A big GGUF is published in parts; all of them together. */
  partsBytes?: number
  recommended: boolean
}

export function modelSizes(
  files: readonly { fileName: string; sizeBytes: number; mmproj?: unknown }[],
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
      readsPhotos: version.readsImages,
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
          readsPhotos: !!file.mmproj,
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

/** What a model's page shows: its engines, the ones it is already on this computer for, and the one that is open. */
export interface ModelPage {
  engines: ChatEngine[]
  here: ChatEngine[]
  engine: ChatEngine | undefined
  group: EngineGroup<ModelSize> | undefined
  /** What each engine gets you, the one the page opens on first, with the size it leads with. */
  stickers: (EngineSticker & { bytes: number })[]
}

/** One answer for the whole page, so its top button and its sizes are always about the same engine. */
export function modelPage(
  sizes: readonly ModelSize[],
  state: {
    picked: ChatEngine | null
    /** The model's GGUF is on this computer, in one size or another. */
    ggufInstalled: boolean
    isHere: (size: ModelSize) => boolean
  }
): ModelPage {
  const groups = sizeGroups(sizes)
  const engines = groups.map((group) => group.engine)
  const here = engines.filter(
    (engine) =>
      (engine === 'llama' && state.ggufInstalled) ||
      sizes.some((size) => size.engine === engine && state.isHere(size))
  )
  const opening = openingEngine(engines, { here, recommended: 'llama' })
  const engine = state.picked && engines.includes(state.picked) ? state.picked : opening
  const leads = groups.map(({ engine: of, choices, rest }) => {
    const lead = choices.find((choice) => choice.word === 'Recommended')?.item
    return {
      engine: of,
      bytes: lead?.sizeBytes ?? 0,
      versions: choices.length + rest.length,
      readsPhotos: lead?.readsPhotos
    }
  })
  const stickers = engineStickers(leads)
    .map((sticker) => ({
      ...sticker,
      bytes: leads.find((lead) => lead.engine === sticker.engine)?.bytes ?? 0
    }))
    .sort((a, b) => Number(b.engine === opening) - Number(a.engine === opening))
  return {
    engines,
    here,
    engine,
    group: groups.find((candidate) => candidate.engine === engine),
    stickers
  }
}
