// What pictures and clips share when they go through OGAI-E: the name a model's files go by, and the chip the person
// picked.
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Ogai, RunRequest } from '@ogai/sdk'
import { getBackendPreference } from './backend-preferences'
import { chipName } from './ogai'

/** A model's files by the names OGAI-E gives them. */
export type MediaModelFiles = { main: string } & Record<string, string>

/** The names each OGAI-E already knows. */
const listed = new WeakMap<Ogai, Set<string>>()

/** One name for each set of files, so a model that gained a part is a model OGAI-E has not seen. */
export async function listMediaModel(
  ai: Ogai,
  kind: 'image' | 'video',
  files: MediaModelFiles
): Promise<string> {
  const parts = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 8)
  const name = `${path.basename(files.main, path.extname(files.main))}-${parts}`
  const known = listed.get(ai) ?? new Set()
  listed.set(ai, known)
  if (!known.has(name)) {
    await ai.pull(name, { recipe: 'sd-cpp', labels: [kind], checkpoints: files })
    known.add(name)
  }
  return name
}

/** Where a picture or clip was made, by its card: `CUDA (NVIDIA RTX ...)`. `reported` is what OGAI-E says of it. */
export function cardLabel(device: string, reported: string | undefined): string {
  if (device === 'cpu') return 'SD runtime (CPU only)'
  return reported?.includes('(')
    ? reported
    : `SD runtime (${chipName(device)} build; device unknown)`
}

/** The chip the person picked. One that can't do the work gives way to the next. */
export function chosenChip(kind: 'image' | 'video'): Pick<RunRequest, 'device' | 'provider'> {
  const chosen = getBackendPreference(kind)
  return chosen === 'auto'
    ? {}
    : { device: chosen as RunRequest['device'], provider: { allow_fallbacks: true } }
}
