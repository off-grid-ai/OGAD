// The record of which engine-store releases this computer runs, `engines/installed.json`: which one leads, the one it
// replaced, and the ones that failed here. The updater adds to it; OGAI-E's door goes back when a new one fails.
import fs from 'node:fs'
import path from 'node:path'
import {
  downgradesShippedEngine,
  type EnginePlatform,
  type ShippedEnginePins
} from '../shared/engine-updates'

interface InstalledEngine {
  version: string
  folder: string
  previousFolder?: string
  /** It has answered a person here, so a later failure is not the release's fault. */
  answered?: boolean
}

export interface InstalledEngines {
  platform: EnginePlatform
  /** Active release per engine id, plus the one it replaced for rollback. */
  engines: Record<string, InstalledEngine>
  /** The release of an engine that failed here. It is not installed again; a later one is. */
  failed?: Record<string, string>
}

export const enginesRoot = (dataDir: string): string => path.join(dataDir, 'engines')
const recordPath = (root: string): string => path.join(root, 'installed.json')

export function readEngineRecord(root: string): InstalledEngines | null {
  try {
    const record: Partial<InstalledEngines> | null = JSON.parse(
      fs.readFileSync(recordPath(root), 'utf8')
    )
    return record?.platform && record.engines && typeof record.engines === 'object'
      ? (record as InstalledEngines)
      : null
  } catch {
    return null
  }
}

export function writeEngineRecord(root: string, record: InstalledEngines): void {
  fs.mkdirSync(root, { recursive: true })
  const temporary = `${recordPath(root)}.partial`
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`)
  fs.renameSync(temporary, recordPath(root))
}

/** The folders to search for engines, before the CUDA pack and the app's own. */
export function activeEngineRoots(
  root: string,
  record: InstalledEngines | null,
  pins: ShippedEnginePins | undefined
): string[] {
  // A machine that gained the CUDA pack keeps its earlier engine beside the CUDA one, which leads.
  const cudaFirst = ([id]: [string, unknown]): number => (id.endsWith('-cuda') ? 0 : 1)
  return Object.entries(record?.engines ?? {})
    .filter(([id, engine]) => !downgradesShippedEngine({ id, version: engine.version }, pins))
    .sort((a, b) => cudaFirst(a) - cudaFirst(b))
    .map(([, engine]) => path.join(root, engine.folder))
    .filter((folder) => fs.existsSync(folder))
}

/** The rest of the app finds the updated engines through this (binRoots, engineFolderDir). */
export function useEngineRoots(roots: string[]): void {
  process.env.OFFGRID_ENGINE_ROOTS = roots.join(path.delimiter)
}

/** The recorded release an engine folder in use belongs to, unless the app came with it. */
function releaseAt(
  root: string,
  engineDir: string
): { record: InstalledEngines; id: string; engine: InstalledEngine } | null {
  const record = readEngineRecord(root)
  const folder = path.relative(root, engineDir).split(path.sep)[0]
  const found = Object.entries(record?.engines ?? {}).find(([, engine]) => engine.folder === folder)
  return record && found ? { record, id: found[0], engine: found[1] } : null
}

/** Notes that the release in `engineDir` has answered. */
export function engineAnswered(root: string, engineDir: string): void {
  const release = releaseAt(root, engineDir)
  if (!release || release.engine.answered) return
  release.engine.answered = true
  writeEngineRecord(root, release.record)
}

/**
 * Goes back from the release in `engineDir`, which failed before it ever answered: to the one it replaced, else to the
 * app's own. True when there was something to go back from.
 */
export function leaveFailedEngine(
  root: string,
  engineDir: string,
  pins: ShippedEnginePins | undefined
): boolean {
  const release = releaseAt(root, engineDir)
  if (!release || release.engine.answered) return false
  const { record, id, engine } = release
  record.failed = { ...record.failed, [id]: engine.version }
  delete record.engines[id]
  const before = engine.previousFolder
  if (before && fs.existsSync(path.join(root, before)))
    record.engines[id] = {
      version: before.slice(`${record.platform}-${id}-`.length),
      folder: before,
      answered: true
    }
  writeEngineRecord(root, record)
  useEngineRoots(activeEngineRoots(root, record, pins))
  return true
}
