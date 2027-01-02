// The same chat model saved for this computer's other engines, found on Hugging Face by the lookup the phone app uses
// too (@offgrid/models findModelVersions).
import {
  findModelVersions,
  modelVersionAt,
  modelsWithEngine,
  readableModelName,
  type ModelVersion,
  type ModelVersionFile
} from '@offgrid/models'
import {
  engineModelId,
  engineModelSource,
  type EngineFormat,
  type EngineVersion
} from '../../shared/engine-model-id'
import { hasExtraEngine } from '../llm/extra-engine-models'
import { mlxEngineStatus } from '../model-server/mlx-engine'
import type { CatalogEntry } from './catalog-logic'

const PLATFORMS: Partial<Record<NodeJS.Platform, 'macos' | 'windows' | 'linux'>> = {
  darwin: 'macos',
  win32: 'windows'
}
const platform = PLATFORMS[process.platform] ?? 'linux'

/** The LiteRT-LM in OGAI-E's engine packs. With it, the lookup offers the file made for a graphics chip first: the
 *  plain one is prepared again at every start, half a minute for a small model. */
const LITERT_LM_VERSION = '0.21.0'

/** The engines beside llama.cpp that this computer has, or can add with one press. */
async function enginesHere(): Promise<EngineFormat[]> {
  return [
    ...(hasExtraEngine('litert') ? (['litert'] as const) : []),
    ...((await mlxEngineStatus()) ? (['mlx'] as const) : [])
  ]
}

export const listEngines = enginesHere

/** The models an engine filter keeps, by family, among those a search names. */
export async function listModelsWithEngine(query: string, engine: EngineFormat): Promise<string[]> {
  return [...(await modelsWithEngine(query, engine))]
}

export async function listEngineVersions(modelId: string): Promise<EngineVersion[]> {
  const formats = await enginesHere()
  // A version already here has its own id; its page lists the family of the repo it came from.
  const repo = engineModelSource(modelId)?.repoId ?? modelId
  if (!formats.length || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return []
  const versions = await findModelVersions(repo, {
    formats,
    platform,
    liteRtRuntime: LITERT_LM_VERSION
  })
  return versions.map((version) => ({
    id: engineModelId(version),
    format: version.format,
    org: version.org,
    name: readableModelName(undefined, version.repoId),
    sizeBytes: version.sizeBytes,
    readsImages: version.readsImages,
    recommended: version.recommended,
    ...(version.quant ? { quant: version.quant } : {})
  }))
}

/** Every file in the models folder's own terms: an MLX model keeps its files in a folder of its name. */
function filesOf(version: ModelVersion): CatalogEntry['files'] {
  // Many LiteRT repos call their file `model.litertlm`, so its repo is part of its name here.
  const local = (file: ModelVersionFile): string =>
    version.format === 'mlx'
      ? `${version.name}/${file.path}`
      : `${version.repoId.replace('/', '--')}--${version.name}`
  const isPrimary = (file: ModelVersionFile): boolean =>
    version.format === 'litert' || file.path === 'config.json'
  // config.json comes last: a folder without it is not a model yet, so a half-finished download is never served.
  return [...version.files]
    .sort((a, b) => Number(isPrimary(a)) - Number(isPrimary(b)))
    .map((file) => ({
      name: local(file),
      url: file.url,
      sizeBytes: file.sizeBytes,
      ...(file.sha256 ? { sha256: file.sha256 } : {}),
      role: isPrimary(file) ? ('primary' as const) : ('aux' as const)
    }))
}

/** What to download for one of these ids, or null when it is not one. */
export async function engineVersionEntry(modelId: string): Promise<CatalogEntry | null> {
  const source = engineModelSource(modelId)
  if (!source) return null
  const version = await modelVersionAt(source, { platform })
  if (!version?.files.length) return null
  return {
    id: modelId,
    name: readableModelName(undefined, version.repoId),
    kind: 'text',
    org: version.org,
    files: filesOf(version)
  } as unknown as CatalogEntry
}
