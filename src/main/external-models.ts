import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isValidGgufFile } from './models/gguf'
import { isDflashFileName, isMtpFileName } from './models/catalog-logic'
import { CATALOG, cleanModelName } from '@offgrid/models'

const knownPackages = CATALOG.filter((entry) =>
  entry.files.some((file) => file.name.toLowerCase().endsWith('.gguf'))
)

// These weights use other bundled runtimes. A GGUF header alone does not make
// an image, video, audio, or embedding weight loadable by llama-server. A Decider
// is a Computer Use decision model: it answers with typed actions, not chat.
const nonChatWeightName =
  /(?:qwen[-_]?image|z[-_]?image|flux|stable[-_]?diffusion|sd3|wan[-_]?2|ltx[-_]?video|hunyuan[-_]?video|whisper|piper|kokoro|mini[-_]?lm|(?:^|[-_])bge[-_]|(?:^|[-_])decider[-_])/i

function matchingPackage(file: string): (typeof CATALOG)[number] | undefined {
  const name = path.basename(file).toLowerCase()
  return knownPackages.find((entry) =>
    entry.files.some(
      (part) => part.role !== 'mmproj' && path.basename(part.name).toLowerCase() === name
    )
  )
}

export interface ExternalModel {
  id: string
  name: string
  primary: string
  mmproj?: string
  kind: 'text' | 'vision'
  sizeBytes: number
  source: 'LM Studio' | 'Ollama' | 'Selected folder' | 'Added folder'
}

function model(
  file: string,
  name: string,
  source: ExternalModel['source'],
  projector?: string
): ExternalModel | null {
  try {
    const resolved = fs.realpathSync(file)
    if (!fs.statSync(resolved).isFile() || !isValidGgufFile(resolved, fs)) return null
    const mmproj =
      projector && isValidGgufFile(projector, fs) ? fs.realpathSync(projector) : undefined
    return {
      id: `external:${createHash('sha256').update(`${source}\0${resolved}`).digest('hex')}`,
      name,
      primary: resolved,
      ...(mmproj ? { mmproj } : {}),
      kind: mmproj ? 'vision' : 'text',
      sizeBytes: fs.statSync(resolved).size,
      source
    }
  } catch {
    return null
  }
}

const GGUF_DEPTH = 4
const isGguf = (file: string): boolean => /\.gguf$/i.test(file)

/** The GGUF files of folders already read, by folder. */
type ReadTrees = ReadonlyMap<string, readonly string[]>

function scanGgufTree(
  root: string,
  source: ExternalModel['source'],
  nestedOnly = false,
  trees?: ReadTrees
): ExternalModel[] {
  const grouped = new Map<string, string[]>()
  const visit = (file: string): void => {
    if (
      !isGguf(file) ||
      isMtpFileName(path.basename(file)) ||
      isDflashFileName(path.basename(file)) ||
      (nestedOnly && !path.relative(root, file).includes(path.sep))
    )
      return
    const directory = path.dirname(file)
    grouped.set(directory, [...(grouped.get(directory) ?? []), file])
  }
  const read = trees?.get(root)
  if (read) read.forEach(visit)
  else walk(root, GGUF_DEPTH, visit)
  const found: ExternalModel[] = []
  for (const files of grouped.values()) {
    const projectors = files.filter((file) => /(?:mmproj|projector)/i.test(path.basename(file)))
    const weights = files.filter((file) => !projectors.includes(file))
    for (const file of files) {
      if (projectors.includes(file)) continue
      const known = matchingPackage(file)
      // Image, video, speech, and Computer Use packages need their own runtime
      // and companions. Never offer one of their weights to the chat engine.
      if (
        (known && known.kind !== 'text' && known.kind !== 'vision') ||
        nonChatWeightName.test(path.basename(file))
      )
        continue
      const expectedProjector = known?.files.find((part) => part.role === 'mmproj')
      const matchedProjector = expectedProjector
        ? projectors.find(
            (part) =>
              path.basename(part).toLowerCase() ===
              path.basename(expectedProjector.name).toLowerCase()
          )
        : projectors.length === 1 && weights.length === 1
          ? projectors[0]
          : undefined
      if (expectedProjector && !matchedProjector) continue
      // A known package reads as its catalog name; any other file reads as a cleaned file name.
      const item = model(
        file,
        known?.name ?? cleanModelName(path.basename(file)),
        source,
        matchedProjector
      )
      if (item) found.push(item)
    }
  }
  return found
}

function walk(root: string, depth: number, visit: (file: string) => void): void {
  if (depth < 0) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    // Hidden folders hold app internals, such as half-finished device transfers.
    if (entry.name.startsWith('.')) continue
    const file = path.join(root, entry.name)
    if (entry.isDirectory()) walk(file, depth - 1, visit)
    else if (entry.isFile()) visit(file)
  }
}

const lmStudioRoot = (home: string): string => path.join(home, '.lmstudio', 'models')

export function discoverExternalModels(
  home = os.homedir(),
  ollamaRoot = process.env.OLLAMA_MODELS,
  selectedRoot?: string,
  extraRoots: string[] = [],
  trees?: ReadTrees
): ExternalModel[] {
  const found: ExternalModel[] = []
  const lmRoot = lmStudioRoot(home)
  found.push(...scanGgufTree(lmRoot, 'LM Studio', false, trees))
  if (selectedRoot && path.resolve(selectedRoot) !== path.resolve(lmRoot)) {
    found.push(...scanGgufTree(selectedRoot, 'Selected folder', true, trees))
  }
  for (const root of extraRoots) {
    found.push(...scanGgufTree(root, 'Added folder', false, trees))
  }
  const roots = [ollamaRoot, path.join(home, '.ollama', 'models'), ...extraRoots]
  if (process.platform === 'linux') roots.push('/usr/share/ollama/.ollama/models')
  for (const root of new Set(roots.filter((value): value is string => Boolean(value)))) {
    const manifestRoot = path.join(root, 'manifests')
    walk(manifestRoot, 5, (file) => {
      try {
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as {
          layers?: Array<{ mediaType?: string; digest?: string }>
        }
        const weights =
          manifest.layers?.filter(
            (layer) => layer.mediaType === 'application/vnd.ollama.image.model'
          ) ?? []
        const weight = weights[0]
        if (weights.length !== 1 || !weight || !/^sha256:[a-f0-9]{64}$/i.test(weight.digest ?? ''))
          return
        const dashed = path.join(root, 'blobs', weight.digest!.replace(':', '-'))
        const blob = fs.existsSync(dashed) ? dashed : path.join(root, 'blobs', weight.digest!)
        const projectorLayers =
          manifest.layers?.filter(
            (layer) => layer.mediaType === 'application/vnd.ollama.image.projector'
          ) ?? []
        const projectorDigest =
          projectorLayers.length === 1 ? projectorLayers[0]?.digest : undefined
        const projector =
          projectorDigest && /^sha256:[a-f0-9]{64}$/i.test(projectorDigest)
            ? (() => {
                const dashedPath = path.join(root, 'blobs', projectorDigest.replace(':', '-'))
                return fs.existsSync(dashedPath)
                  ? dashedPath
                  : path.join(root, 'blobs', projectorDigest)
              })()
            : undefined
        // Ollama names a model "<name>:<tag>" (manifests/<registry>/<namespace>/<name>/<tag>).
        const [, namespace, modelName, tag] = path.relative(manifestRoot, file).split(path.sep)
        const ollamaName = modelName
          ? `${namespace && namespace !== 'library' ? `${namespace}/` : ''}${modelName}${tag && tag !== 'latest' ? `:${tag}` : ''}`
          : path.basename(file)
        const item = model(blob, cleanModelName(ollamaName), 'Ollama', projector)
        if (item) found.push(item)
      } catch {
        /* skip incomplete manifests */
      }
    })
  }
  const unique = new Map<string, ExternalModel>()
  for (const item of found) if (!unique.has(item.primary)) unique.set(item.primary, item)
  return [...unique.values()]
}

/** `walk` for GGUF files that leaves the app free between folders. */
async function readGgufTree(root: string): Promise<string[]> {
  const files: string[] = []
  let level = [root]
  for (let depth = 0; depth <= GGUF_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = []
    for (const directory of level) {
      const entries = await fs.promises.readdir(directory, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) next.push(file)
        else if (entry.isFile() && isGguf(file)) files.push(file)
      }
    }
    level = next
  }
  return files
}

/** How long a search of the folders is good for before the next read starts another. */
const SEARCH_AGAIN_MS = 30_000

/** One order whichever way the folders were read, so a list never reshuffles by itself. */
const byPath = (a: ExternalModel, b: ExternalModel): number => (a.primary < b.primary ? -1 : 1)

let held: { key: string; at: number; models: ExternalModel[] } | null = null
let searching: Promise<void> | null = null
const changeListeners = new Set<() => void>()

/** Told when a background search found a model added or removed outside the app. */
export function onExternalModelsChanged(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => changeListeners.delete(listener)
}

async function searchAgain(key: string, selectedRoot: string, extraRoots: string[]): Promise<void> {
  const started = held
  const trees = new Map<string, string[]>()
  for (const root of new Set([lmStudioRoot(os.homedir()), selectedRoot, ...extraRoots])) {
    trees.set(root, await readGgufTree(root))
  }
  const models = discoverExternalModels(undefined, undefined, selectedRoot, extraRoots, trees).sort(
    byPath
  )
  // A newer read replaced the list meanwhile (other folders, or the same ones read again): keep it.
  if (held !== started || held?.key !== key) return
  const ids = (list: ExternalModel[]): string =>
    list.map((item) => `${item.id} ${item.mmproj ?? ''} ${item.name} ${item.sizeBytes}`).join('\n')
  const changed = ids(models) !== ids(held.models)
  held = { key, at: Date.now(), models }
  if (changed) changeListeners.forEach((listener) => listener())
}

/**
 * The models other apps and added folders hold, from the last search. An added folder can be a whole
 * home folder of 20,000 folders, and every model list asks for this, so only the first read for a set
 * of folders searches them before it answers; later searches run in the background.
 */
export function externalModels(selectedRoot: string, extraRoots: string[]): ExternalModel[] {
  const key = JSON.stringify([selectedRoot, extraRoots])
  if (held?.key !== key) {
    const models = discoverExternalModels(undefined, undefined, selectedRoot, extraRoots).sort(
      byPath
    )
    held = { key, at: Date.now(), models }
    return models
  }
  if (!searching && Date.now() - held.at > SEARCH_AGAIN_MS) {
    searching = searchAgain(key, selectedRoot, extraRoots)
      .catch((error) => console.warn('[models] folder search failed:', error))
      .finally(() => {
        searching = null
      })
  }
  return held.models.filter((item) => fs.existsSync(item.primary))
}
