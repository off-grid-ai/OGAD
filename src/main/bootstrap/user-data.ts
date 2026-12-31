import './no-telemetry'
import { app } from 'electron'
import fs from 'node:fs'
import { join } from 'node:path'
import { beginProductIdentityBootstrap } from '../product-identity-lifecycle'
import { repairMissingDefaultKeychainAtBootstrap } from '../secure-storage-bootstrap'
import { configureRuntime } from '../runtime-env'
import { readModelStorageChoice } from '../model-storage-choice'
import { awaitPreviousAppExit } from './updated-app-handoff'

let restoreProductName: (() => void) | null = null

function initializeUserData(): void {
  // First: wait out the app that installed this update, before anything opens the profile.
  awaitPreviousAppExit()
  const security = repairMissingDefaultKeychainAtBootstrap(process.platform, app.isPackaged)
  if (security?.status === 'repaired') console.warn(`[secure-storage] ${security.detail}`)
  else if (security && security.status !== 'healthy') {
    console.error(`[secure-storage] ${security.detail}`)
  }

  restoreProductName = beginProductIdentityBootstrap(app, process.platform)

  if (process.env.OFFGRID_USER_DATA) {
    fs.mkdirSync(process.env.OFFGRID_USER_DATA, { recursive: true })
    app.setPath('userData', process.env.OFFGRID_USER_DATA)
    configureRuntime({
      modelsDir: readModelStorageChoice(process.env.OFFGRID_USER_DATA) ?? undefined
    })
    console.log('[userData] override path:', process.env.OFFGRID_USER_DATA)
    return
  }

  const appData = app.getPath('appData')
  const production = join(appData, 'Off Grid AI Desktop')
  // Moves an old profile's file or folder into the real profile, once, never over one already there.
  // The real profile is created only when something moves into it, so a dev build leaves it alone.
  const move = (fromDir: string, name: string): void => {
    try {
      const source = join(fromDir, name)
      const destination = join(production, name)
      if (fs.existsSync(source) && !fs.existsSync(destination)) {
        fs.mkdirSync(production, { recursive: true })
        fs.renameSync(source, destination)
      }
    } catch (error) {
      console.warn('[userData] migrate skip', name, error)
    }
  }
  // Models from the old app names move for every build, so none needs a second multi-GB download.
  move(join(appData, 'My Memories'), 'models')
  move(join(appData, 'my-memories'), 'models')

  // Dev builds keep their own database, secrets and settings, so testing never touches the
  // real profile (passwords, meetings, notes). Models are shared: no second multi-GB download.
  if (!app.isPackaged) {
    const dev = join(appData, 'Off Grid AI Desktop Dev')
    fs.mkdirSync(dev, { recursive: true })
    app.setPath('userData', dev)
    configureRuntime({
      modelsDir:
        readModelStorageChoice(dev) ??
        readModelStorageChoice(production) ??
        join(production, 'models')
    })
    console.log('[userData] dev path:', dev)
    return
  }

  const canonical = production
  // The old database moves only into the real profile, never into a dev build's own.
  move(join(appData, 'my-memories'), 'memories.db')
  move(join(appData, 'My Memories'), 'memories.db')
  fs.mkdirSync(canonical, { recursive: true })
  app.setPath('userData', canonical)
  configureRuntime({ modelsDir: readModelStorageChoice(canonical) ?? undefined })
  console.log('[userData] canonical path:', canonical)
}

try {
  initializeUserData()
} catch (error) {
  console.error('[userData] initialization failed', error)
  app.exit(1)
  throw error
}

/** Restore the visible product name after Electron finishes its secure-storage lookup. */
export function restoreCanonicalProductName(): void {
  if (!restoreProductName) throw new Error('User data was not initialized.')
  restoreProductName()
}
