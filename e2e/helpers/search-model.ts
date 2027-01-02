import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Where the app keeps its models for the person using this computer. */
const appModels = (): string =>
  process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library/Application Support/Off Grid AI Desktop/models')
    : path.join(
        process.env.APPDATA ?? process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'),
        'Off Grid AI Desktop/models'
      )

const searchModels = (): string =>
  process.env.OFFGRID_E2E_EMBEDDING_CACHE ?? path.join(appModels(), '.cache', 'Xenova')

const searchEngine = (): string => path.resolve('build/ogai-e/bin/ort-server')

/** What a journey about the real search lacks on this computer, or null when it can run. */
export function searchMissing(): string | null {
  if (!fs.existsSync(searchModels()))
    return `Needs the search models at ${searchModels()} (OFFGRID_E2E_EMBEDDING_CACHE names another place)`
  return fs.existsSync(searchEngine()) ? null : `Needs the search engine at ${searchEngine()}`
}

/** Give a test profile the real search: this computer's search models, and the engine that runs them. */
export function installSearch(binDir: string, modelsDir: string): void {
  const missing = searchMissing()
  if (missing) throw new Error(missing)
  const cache = path.join(modelsDir, '.cache')
  fs.mkdirSync(cache, { recursive: true })
  fs.symlinkSync(searchModels(), path.join(cache, 'Xenova'), 'junction')
  fs.mkdirSync(binDir, { recursive: true })
  fs.symlinkSync(searchEngine(), path.join(binDir, 'ort-server'), 'junction')
}
