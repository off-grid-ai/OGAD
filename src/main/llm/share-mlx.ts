import fs from 'node:fs'
import path from 'node:path'
import { mlxStore } from 'ogai-e'

/** OGAI-E uses the MLX the person already added with "Add MLX", and the other way round: one copy, downloaded once.
 *  Each keeps its own cache folder, so the MLX folder in OGAI-E's is a link to the app's. */
export function shareMlx(appCache: string, ogaiCache: string): void {
  const [ours, theirs] = [mlxStore(appCache), mlxStore(ogaiCache)]
  if (fs.lstatSync(theirs, { throwIfNoEntry: false })) return
  fs.mkdirSync(ours, { recursive: true })
  fs.mkdirSync(path.dirname(theirs), { recursive: true })
  fs.symlinkSync(ours, theirs, 'dir')
}
