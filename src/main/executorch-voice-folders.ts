// Where ExecuTorch voices live on disk: the downloaded cache and any bundled or shared copy.
// Its own module so the engine API can list voices without loading the read-aloud service.
import fs from 'fs'
import path from 'path'
import { modelReadDirectories } from './model-paths'
import { modelsDir, resourceDirs } from './runtime-env'

export const downloadedVoices = (): string => path.join(modelsDir(), '.cache', 'executorch-speech')

export function bundledCacheDirectory(): string | undefined {
  return [
    ...modelReadDirectories()
      .filter((root) => root !== modelsDir())
      .map((root) => path.join(root, '.cache', 'executorch-speech')),
    ...resourceDirs().map((root) => path.join(root, 'speech-assets')),
    path.resolve(process.cwd(), '../executorch-speech/generated/default-assets')
  ].find((candidate) => fs.existsSync(path.join(candidate, 'index.json')))
}

/** Where ExecuTorch's voices are: the folder they are downloaded to, then the one this build ships. */
export function executorchVoiceFolders(): { main: string; bundled?: string } | undefined {
  const [main, bundled] = [downloadedVoices(), bundledCacheDirectory()].filter(
    (folder): folder is string =>
      folder !== undefined && fs.existsSync(path.join(folder, 'index.json'))
  )
  return main ? { main, ...(bundled ? { bundled } : {}) } : undefined
}
