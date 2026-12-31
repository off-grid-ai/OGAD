// Where ExecuTorch voices live on disk: the downloaded cache and any bundled or shared copy.
// Its own module so the engine API can list voices without loading the read-aloud service.
import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'
import { executorchVoiceFiles } from '@offgrid/speech'
import { modelReadDirectories } from './model-paths'
import { modelsDir, resourceDirs } from './runtime-env'

const cacheIn = (root: string): string => path.join(root, '.cache', 'executorch-speech')
const isCache = (folder: string): boolean => fs.existsSync(path.join(folder, 'index.json'))

export const downloadedVoices = (): string => cacheIn(modelsDir())

/** Every folder of voices on this computer: the downloaded ones, then other models folders, then this build's. */
export const voiceCaches = (): string[] =>
  [
    ...new Set([
      downloadedVoices(),
      ...modelReadDirectories().map(cacheIn),
      ...resourceDirs().map((root) => path.join(root, 'speech-assets'))
    ])
  ].filter(isCache)

export const bundledVoices = (): string | undefined =>
  voiceCaches().find((folder) => folder !== downloadedVoices())

/** Where ExecuTorch's voices are: the folder they are downloaded to, then the one this build ships. */
export function executorchVoiceFolders(): { main: string; bundled?: string } | undefined {
  const [main, bundled] = voiceCaches()
  return main ? { main, ...(bundled ? { bundled } : {}) } : undefined
}

/** The files of a voice, under the names they are kept by: each says where it came from. */
export const executorchFiles = (id: string): { name: string; url: string }[] =>
  executorchVoiceFiles(id).map(({ part, url }) => {
    const place = createHash('sha256').update(url).digest('hex').slice(0, 12)
    return { name: `${part}-${place}-${path.basename(new URL(url).pathname)}`, url }
  })
