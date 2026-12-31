// Chat models that only an engine beside llama.cpp runs: a LiteRT file, or a folder saved by MLX or for ANEMLL. The
// models manager knows single files, so these are found by what is in the models folder.
import fs from 'node:fs'
import path from 'node:path'
import { extraEngines, readEngineFolder } from 'ogai-e'
import { ogaiEngineDir } from '../runtime-env'

type ExtraEngine = 'litert' | 'anemll' | 'mlx'

export interface ExtraEngineModel {
  /** The file's or the folder's name, which is also what OGAI-E calls it. */
  id: string
  path: string
  recipe: ExtraEngine
}

/** Whether this folder is a model saved by MLX. Other software's SafeTensors look alike by name, so its own
 *  mark inside the first weights file decides. */
function isMlxModel(dir: string): boolean {
  let file: number | undefined
  try {
    const weights = fs.readdirSync(dir).filter((name) => name.endsWith('.safetensors'))
    if (!weights.length || !fs.existsSync(path.join(dir, 'config.json'))) return false
    file = fs.openSync(path.join(dir, weights.sort()[0]!), 'r')
    // SafeTensors: eight bytes of length, then that much JSON.
    const length = Buffer.alloc(8)
    fs.readSync(file, length, 0, 8, 0)
    const size = Number(length.readBigUInt64LE())
    if (size > 100_000_000) return false
    const header = Buffer.alloc(size)
    fs.readSync(file, header, 0, size, 8)
    const { __metadata__: about } = JSON.parse(header.toString('utf8')) as {
      __metadata__?: { format?: string }
    }
    return about?.format === 'mlx'
  } catch {
    return false
  } finally {
    if (file !== undefined) fs.closeSync(file)
  }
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
