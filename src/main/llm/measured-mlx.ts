// Which copy of a chat model was faster on this Mac, MLX's or llama.cpp's, as the app measured it before OGAI-E did.
// OGAI-E takes these over, so nothing is measured twice and no Mac changes engine because of an update.
import fs from 'node:fs'
import path from 'node:path'
import type { MlxChoice } from 'ogai-e'
import { dataDir } from '../runtime-env'
import { installedChatFiles } from './chat-files'

/** By the names of the files, as OGAI-E keeps them. An MLX model's id in the app is its folder's name already. */
export async function measuredMlx(): Promise<MlxChoice[]> {
  let kept: MlxChoice[]
  try {
    const file = path.join(dataDir(), 'mlx-choices.json')
    kept = Object.values(JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, MlxChoice>)
  } catch {
    return []
  }
  const known: MlxChoice[] = []
  for (const choice of kept) {
    const files = await installedChatFiles(choice.gguf).catch(() => null)
    if (files) known.push({ ...choice, gguf: path.basename(files.path) })
  }
  return known
}
