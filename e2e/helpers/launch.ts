import {
  _electron as electron,
  type ElectronApplication,
  type Locator,
  type Page
} from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installOgaiEngines } from '../../src/main/__tests__/harness/fake-ogai-engines'

/**
 * The ONE seam every spec launches the app through.
 *
 * Two targets, chosen by env so the same specs verify both:
 *
 *   (default)                     -> the DEV build: `electron .` over the source tree
 *   OFFGRID_E2E_TARGET=packaged   -> the PRODUCTION build: the installed, signed, notarized
 *                                    .app bundle
 *
 * Why it matters: a green dev-build run says nothing about the artifact users install. Signing,
 * notarization, the ASAR integrity fuses, and the bundled llama-server/whisper binaries with
 * their @rpath closure only exist in the packaged app — and that is precisely where releases
 * have broken before. Specs previously hardcoded `args: ['.']`, so the production build could
 * not be exercised at all.
 *
 * Callers pass only what varies (env, extra Chromium flags); the target decision lives here,
 * so adding a target needs no spec changes.
 */

const PACKAGED_BUNDLE = process.env.OFFGRID_PACKAGED_APP ?? '/Applications/Off Grid AI Desktop.app'

export const packagedExecutable = (): string =>
  path.join(PACKAGED_BUNDLE, 'Contents', 'MacOS', 'Off Grid AI Desktop')

export const targetIsPackaged = (): boolean => process.env.OFFGRID_E2E_TARGET === 'packaged'

export const packagedAppBundle = (): string => PACKAGED_BUNDLE

/** Reason the packaged target can't run, or null when it can. */
export const packagedTargetUnavailable = (): string | null => {
  if (!targetIsPackaged()) return null
  if (process.platform !== 'darwin') return 'the packaged target is macOS-only'
  if (!fs.existsSync(packagedExecutable())) {
    return `no installed app at ${PACKAGED_BUNDLE} (set OFFGRID_PACKAGED_APP to point elsewhere)`
  }
  return null
}

/**
 * Seed a cached Pro license into the launch profile so pro-dependent specs can run against the
 * PACKAGED build.
 *
 * Why this is needed: getForcedProActivation (src/main/bootstrap/pro-activation.ts) honours
 * OFFGRID_PRO=1 only when NOT packaged — a shipped app deliberately cannot be unlocked by an env
 * var, it must satisfy a real license check. So in a packaged run every pro spec failed with
 * "No handler registered for 'vault:init' / 'clipboard:list'", because pro never activated.
 *
 * Why a CACHED fixture rather than activating per run: each spec uses a fresh temp profile, and
 * Keygen claims a machine slot per device fingerprint. Activating per launch would register a new
 * machine on every app start (20+ per suite run). Instead we activate ONCE out-of-band and copy
 * the resulting license.json + device-fingerprint in, so every run reuses the SAME machine slot
 * and validates offline from cache — zero additional activations.
 *
 * Seeded ONLY when the spec asks for pro (OFFGRID_PRO=1). Specs that pass OFFGRID_PRO=0 assert
 * free-tier UI (locked tabs, upgrade screens) and must stay unlicensed — '0' forces free even
 * when packaged, so those stay deterministic.
 *
 * The fixture lives OUTSIDE the repo (default ~/.offgrid-e2e-license) and holds a real license
 * key — never commit it, never print its contents.
 */
const LICENSE_FIXTURE_FILES = ['license.json', 'device-fingerprint']

export const licenseFixtureDir = (): string =>
  process.env.OFFGRID_E2E_LICENSE_FIXTURE ?? path.join(os.homedir(), '.offgrid-e2e-license')

export const licenseFixtureAvailable = (): boolean =>
  LICENSE_FIXTURE_FILES.every((f) => fs.existsSync(path.join(licenseFixtureDir(), f)))

const seedLicense = (env: Record<string, string>): void => {
  const userDataDir = env.OFFGRID_USER_DATA
  if (!userDataDir || env.OFFGRID_PRO !== '1' || !licenseFixtureAvailable()) return
  fs.mkdirSync(userDataDir, { recursive: true })
  for (const file of LICENSE_FIXTURE_FILES) {
    fs.copyFileSync(path.join(licenseFixtureDir(), file), path.join(userDataDir, file))
  }
}

/**
 * Collect what the e2e run actually executes, so it stops being invisible.
 *
 * 25 specs drive the real app - devices-sync.spec.ts alone stands up a synthetic peer with a real
 * SyncEngine, StateSync, FileTransferManager and ClipboardSyncCoordinator - and none of it counted
 * towards coverage, because Playwright launches Electron as its own process and nothing instrumented it.
 * Files exercised only here read 0%, and "absent from the report" read as "nothing executes this".
 *
 * Node writes V8 coverage itself when NODE_V8_COVERAGE names a directory, so the main process needs no
 * instrumentation library - only the variable. Each launch appends its own JSON files, so a whole suite
 * accumulates into one directory and c8 turns it into an Istanbul report afterwards:
 *
 *   OFFGRID_E2E_COVERAGE=/tmp/cov-e2e npm run test:e2e
 *   ../shared/node_modules/.bin/c8 report --temp-directory=/tmp/cov-e2e \
 *     --src=src --src=pro --reporter=json --report-dir=/tmp/cov-e2e-istanbul
 *
 * Off by default: writing coverage on every developer run costs time and disk for no benefit, and a
 * variable that is absent leaves Electron behaving exactly as it did before.
 *
 * The RENDERER is not covered by this - V8 coverage here is the main process only. Renderer coverage
 * needs page.coverage.startJSCoverage per spec plus a sourcemap remap through the electron-vite bundle,
 * which is the remaining half of this job.
 */
const withCoverage = (env: Record<string, string>): Record<string, string> => {
  const directory = process.env.OFFGRID_E2E_COVERAGE
  if (!directory) return env
  fs.mkdirSync(directory, { recursive: true })
  return { ...env, NODE_V8_COVERAGE: directory }
}

/** A spec that brings its own engine programs (OFFGRID_BIN_DIR) gets OGAI-E's folder around them, as every installer has:
 *  the app asks OGAI-E for each model, and OGAI-E starts the spec's program. */
const withOgaiEngines = (env: Record<string, string>): Record<string, string> => {
  const { OFFGRID_BIN_DIR: programs, OFFGRID_USER_DATA: profile } = env
  if (!programs || !profile || env.OFFGRID_ENGINE_FOLDER || env.OFFGRID_RESOURCE_DIR) return env
  const folder = path.join(profile, 'e2e-ogai-e')
  installOgaiEngines(folder, programs)
  return { ...env, OFFGRID_ENGINE_FOLDER: folder }
}

export interface LaunchOptions {
  env?: Record<string, string | undefined>
  /** Leave launch-time offers (Tidy up) for the spec to answer, instead of "Not now". */
  keepLaunchOffers?: boolean
  /** Extra Chromium/Electron flags (e.g. fake media devices). Applied to both targets. */
  extraArgs?: string[]
  /** Working directory for the DEV target's app process. The native actions
   *  helper resolves dev candidates relative to cwd, so a spec can plant a
   *  fake helper in a temp dir and point the app at it. Ignored when
   *  packaged (resolution uses resourcesPath there). */
  cwd?: string
  /** App entry for the DEV target, in place of the repo root (a fixture that patches a native
   *  boundary and then starts out/main/index.js). Ignored when packaged. */
  appEntry?: string
}

/** The Tidy up offer: it opens at launch when stored data predates the current rules, which the
 *  seeded fixtures do. A spec about Tidy up itself launches with keepLaunchOffers. */
export const tidyUpDialog = (page: Page): Locator =>
  page.getByRole('dialog', { name: 'Tidy up your timeline, people and to-dos' })

/** The GPU setup step: on a machine with an NVIDIA GPU the app offers its GPU download before the
 *  shell (PerformancePackGate). A Mac never shows it, so specs written there never met it. */
export const gpuSetupStep = (page: Page): Locator =>
  page.getByText('Optional setup', { exact: true })

// Skip for now, as a person who wants the app first would; the GPU download is not the journey.
const skipGpuSetupOn = (page: Page): void => {
  void page
    .addLocatorHandler(gpuSetupStep(page), async () => {
      await page.getByRole('button', { name: 'Skip for now', exact: true }).click()
    })
    .catch(() => {
      /* the window closed first */
    })
}

/** For specs that launch Electron themselves: skip the GPU setup step in every window. */
export const skipGpuSetup = (app: ElectronApplication): ElectronApplication => {
  for (const page of app.windows()) skipGpuSetupOn(page)
  app.on('window', skipGpuSetupOn)
  return app
}

/** Answer launch-time offers the way a person would ("Not now"), whenever one covers the window,
 *  so a spec about something else is not blocked by a modal it never asked about. */
const answerLaunchOffers = (app: ElectronApplication): ElectronApplication => {
  const register = (page: Page): void => {
    void page
      .addLocatorHandler(tidyUpDialog(page), async (dialog) => {
        await dialog.getByRole('button', { name: 'Not now', exact: true }).click()
      })
      .catch(() => {
        /* the window closed first */
      })
    skipGpuSetupOn(page)
  }
  for (const page of app.windows()) register(page)
  app.on('window', register)
  return app
}

export const launchOffGrid = async (options: LaunchOptions = {}): Promise<ElectronApplication> => {
  const env = withCoverage({ ...process.env, ...options.env } as Record<string, string>)
  // A runner that itself lives inside Electron (VS Code tasks, agent
  // sandboxes) exports ELECTRON_RUN_AS_NODE=1; inherited, it turns the
  // launched app into plain Node - electron.app is undefined and every spec
  // dies with "Process failed to launch". The app under test must never
  // run as node.
  delete env.ELECTRON_RUN_AS_NODE
  const extraArgs = options.extraArgs ?? []
  const offers = (app: ElectronApplication): ElectronApplication =>
    options.keepLaunchOffers ? app : answerLaunchOffers(app)

  if (targetIsPackaged()) {
    const unavailable = packagedTargetUnavailable()
    if (unavailable) throw new Error(`Cannot launch the packaged app: ${unavailable}`)
    // A packaged build ignores OFFGRID_PRO=1, so pro specs need a real cached license.
    seedLicense(env)
    // A packaged app loads its own app.asar — passing '.' would point it at the repo instead.
    return offers(
      await electron.launch({ executablePath: packagedExecutable(), args: extraArgs, env })
    )
  }
  // The DEV target needs it too, and for a different reason than pro activation: OFFGRID_PRO=1 unlocks
  // the pro SURFACES, but joining a mesh consumes a licensed seat, so pairing asks the entitlement layer
  // for a credential and refuses with "Pro license pairing is unavailable on this device" when there is
  // none. Seeding is a no-op when the spec asked for a free build or the fixture is absent, so specs that
  // assert free-tier UI stay unlicensed and deterministic.
  seedLicense(env)
  // The app path must stay absolute once a spec overrides cwd.
  return offers(
    await electron.launch({
      args: [path.resolve(options.appEntry ?? '.'), ...extraArgs],
      env: withOgaiEngines(env),
      cwd: options.cwd
    })
  )
}
