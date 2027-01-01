// Chat models that only an engine beside llama.cpp runs: a LiteRT file, or a folder saved by MLX or for ANEMLL. The
// models manager knows single files, so these are found by what is in the models folder.
import fs from 'node:fs'
import path from 'node:path'
import { extraEngines, isMlxModel, readEngineFolder } from 'ogai-e'
import { ogaiEngineDir } from '../runtime-env'

type ExtraEngine = 'litert' | 'anemll' | 'mlx'

export interface ExtraEngineModel {
  /** The file's or the folder's name, which is also what OGAI-E calls it. */
  id: string
  path: string
  recipe: ExtraEngine
}

function engineFor(name: string, whole: string): ExtraEngine | undefined {
  if (name.endsWith('.litertlm')) return 'litert'
  if (fs.existsSync(path.join(whole, 'meta.yaml'))) return 'anemll'
  return isMlxModel(whole) ? 'mlx' : undefined
}

export function extraEngineModels(modelsDir: string): ExtraEngineModel[] {
  let names: string[]
  try {
    names = fs.readdirSync(modelsDir)
  } catch {
    return []
  }
  return names.flatMap((id) => {
    const whole = path.join(modelsDir, id)
    const recipe = engineFor(id, whole)
    return recipe ? [{ id, path: whole, recipe }] : []
  })
}

/** Whether OGAI-E has this engine here. MLX is no program in its folder: mlxEngineStatus() says that one. */
export function hasExtraEngine(recipe: 'litert' | 'anemll'): boolean {
  const dir = ogaiEngineDir()
  return dir !== null && recipe in extraEngines(readEngineFolder(dir))
}
