import { restoreCanonicalProductName } from './bootstrap/user-data'
import { createWindowAndScheduleModelStorageCleanup } from './bootstrap/model-storage-cleanup'
import { app, shell, BrowserWindow, Menu, protocol, session, screen, crashReporter } from 'electron'
import { isBackgroundLaunch } from '../shared/quick-paste-shortcut'
import { tmpdir } from 'os'

// Electron 39 needs the portal to register global shortcuts on Wayland.
// Clipboard's Ctrl+Shift+C depends on this before app ready.
if (
  process.platform === 'linux' &&
  (process.env['XDG_SESSION_TYPE'] === 'wayland' || process.env['WAYLAND_DISPLAY'])
) {
  app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal')
}

// Custom scheme to serve local capture screenshots to the renderer (file:// is
// blocked there). Registered before app 'ready'; handled after.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'ogcapture',
    privileges: { secure: true, supportFetchAPI: true, bypassCSP: true, stream: true }
  },
  {
    scheme: 'ogartifact',
    privileges: { standard: true, secure: true, stream: true }
  }
])
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { setupIPC, stopEveryReply } from './ipc' // IMPORT FROM IPC ONLY
import { initializeAIRequestLogs } from './ai-request-log-store'
import { performancePack } from './performance-pack'
import { setupRagIPC } from './rag-ipc'
import { setupMcpIpc } from './mcp-ipc'
import { registerToolExtension } from './tools'
import { registerNativeActionTools } from './tools/nativeActionToolExtension'
import { setupDesktopBackupIPC } from './backup/ipc'
import { preloadPath } from './preload-path'
import { useOwnDictionaries } from './spelling-dictionaries'
import { rendererHtmlPath } from './renderer-path'
import { getMainWindow, setMainWindow } from './main-window'
import { setGatewayPowerBlocker, startModelServer, stopModelServer } from './model-server'
import { measuredMlx } from './llm/measured-mlx'
import { stopOgai, takeMeasuredMlxFrom } from './ogai'
import { parseGatewayLaunchOverride } from '@offgrid/models'
import { startMediaServer, stopMediaServer, mediaUrlFor } from './media-server'
import { capturePathFromUrl, serveCaptureFile } from './ogcapture-serve'
import { serveArtifactPreview } from './artifact-preview'
import { ipcMain, powerSaveBlocker } from 'electron'
import { loadProEntitlementProvider, loadProFeaturesMain } from './bootstrap/loadProFeaturesMain'
import { resolveWindowPresentation } from './bootstrap/window-presentation'
import { callHook, HOOKS } from './bootstrap/hookRegistry'
import { handOverShareLink } from './share-link'
import { mayUseIsolatedEvidenceInstance } from './bootstrap/isolated-evidence-instance'

/**
 * Whether this launch may put itself on screen or take the keyboard. Resolved ONCE: the main window, the Dock
 * tile, the second-instance focus and every window pro opens must all give the same answer, or a headless run
 * is only partly headless - which is exactly the bug this fixes.
 */
const windowPresentation = resolveWindowPresentation(process.env)

takeMeasuredMlxFrom(measuredMlx)

/** A shared meeting's link opened a free profile: Meetings says what it is and how to get it. False until a
 *  window has its screens up to show it (a locked database can hold the window back). */
const showMeetings = (): boolean => {
  const ready = BrowserWindow.getAllWindows().filter(
    (win) =>
      !win.isDestroyed() && win.webContents.getURL() !== '' && !win.webContents.isLoadingMainFrame()
  )
  for (const win of ready) win.webContents.send('navigate', 'meetings')
  return ready.length > 0
}
import {
  initLicensing,
  refreshCachedProEntitlement,
  revalidateProEntitlement
} from './licensing/license-service'
import { PERSONAL_MESH_ENTITLEMENT_REVALIDATION_INTERVAL_MS } from '@offgrid/sync'
import { setupLicenseIpc } from './license-ipc'
import { setupUiMotionIpc } from './ui-motion'
import { setupWindowZoom, stepWindowZoom } from './window-zoom'
import { nativeImage } from 'electron'
import {
  purgeLegacyChatImports,
  getSetting,
  optimizeDB,
  startIndexRebuilds,
  stopIndexRebuilds
} from './database'
import { modalityQueue } from './modality-queue/queue'
import { applyQueueConfig, readQueueConfig } from './modality-queue/config'
import { liveMemory, registerRuntime } from './runtime-manager'
import { guardConsoleStreams } from './stream-guards'
import { PRODUCT_NAME } from '../shared/product-identity'
import { installMediaPermissionHandler } from './media-permission'
import { localMediaRoots } from './media-roots'
import { resourceDirs } from './runtime-env'
import {
  flushDiagnosticLog,
  installDiagnosticConsoleCapture,
  installIpcDiagnostics,
  writeDiagnosticLog
} from './diagnostics-log'
import { registerStartupStatusIpc } from './startup-ipc'
import { runIndependentStartupStages, runStartupStage } from './startup-stages'
import {
  applicationShutdown,
  commitApplicationRelaunch,
  installApplicationShutdown,
  registerCoreShutdownOwners,
  requestApplicationRelaunch
} from './shutdown'
import { shutdownRuntimes } from './runtime-manager'
import { saveRepliesBeforeClosing } from './close-while-answering'
import { hideWindowsForQuit } from './quit-windows'
import { updatedAppIsStarting } from './bootstrap/updated-app-handoff'
import { shutdownModelDownloads } from './models/download-queue'
import {
  analytics,
  installAnalytics,
  registerFeatureSnapshotSource,
  reportAppOpened
} from './analytics'
import { registerCoreAnalyticsSources } from './analytics-sources'
import { nativeSteps } from './native-step-guard'
import { startLocalCrashEvidence } from './bootstrap/crash-evidence'
import { withUtm } from '../shared/utm'
import { databaseUnlockWaitDone } from './database-recovery-dialog'

// Before anything logs: a broken stdout/stderr pipe (parent/e2e-harness exited, closed pipe)
// must never crash main via an uncaught EPIPE. See stream-guards.ts.
guardConsoleStreams([process.stdout, process.stderr])

installDiagnosticConsoleCapture()
writeDiagnosticLog('app', 'bootstrap.started', {
  version: app.getVersion(),
  packaged: app.isPackaged,
  platform: process.platform,
  arch: process.arch
})
startLocalCrashEvidence(crashReporter, nativeSteps(), app.getPath('crashDumps'))

installApplicationShutdown(app, applicationShutdown, ({ owner, error }) =>
  console.error(`[shutdown] ${owner} failed`, error)
)
registerCoreShutdownOwners(applicationShutdown, {
  stopGateway: stopModelServer,
  stopMediaServer,
  stopModelRuntimes: shutdownRuntimes,
  stopModelDownloads: shutdownModelDownloads
})
applicationShutdown.register({ name: 'core:ogai-e', shutdown: stopOgai })
// A clean quit is not a crash: no step that is mid-run now may stay blocked next launch.
applicationShutdown.register({ name: 'core:native-steps', shutdown: () => nativeSteps().settle() })

async function createWindow(): Promise<void> {
  // Open filling the screen, because this is a desktop-first, dense app: multi-column grids, master
  // detail lists and side panels. At 900x670 the Models grid collapsed to one card per row, the chat
  // history rail ate a third of the width, and every screen looked like a phone layout stretched.
  //
  // The work area, not the display bounds - that excludes the menu bar and Dock, so the window fills
  // what the user can actually use. maximize() on top of it because the work area is only the
  // starting size; maximizing is what makes the OS treat the window as filled and keeps it that way
  // through a display change.
  //
  // Not fullscreen: on macOS that moves the app to its own Space and hides the menu bar, so a user who
  // just wanted a big window loses Mission Control and every other window alongside it.
  const { workAreaSize } = screen.getPrimaryDisplay()
  const mainWindow = new BrowserWindow({
    width: workAreaSize.width,
    height: workAreaSize.height,
    // Low enough to stack the app with other windows on one portrait monitor (Mac 28 Nov 2026).
    minWidth: 450,
    minHeight: 480,
    show: false,
    title: PRODUCT_NAME,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' || process.platform === 'win32' ? { icon } : {}),
    webPreferences: {
      preload: preloadPath(),
      sandbox: false, // REQUIRED for IPC
      contextIsolation: true,
      plugins: true, // Chromium's built-in PDF viewer (chat attachment viewer) needs this
      devTools: is.dev // no inspector in the packaged/production build (tamper-proofing)
    }
  })

  // Record THE main window so callers that lay a view over it (the browser
  // rail) attach to the right window, not a stray overlay from getAllWindows().
  setMainWindow(mainWindow)

  // Maximized before the first paint, not on ready-to-show: the window is still hidden here, so it
  // opens at full size instead of appearing at the constructed size and jumping. It also means anything
  // that reads the window as soon as it exists sees the real geometry - on ready-to-show the renderer
  // can already have loaded, so the size depended on which happened first.
  //
  // Not in a headless run: maximize() also SHOWS a hidden window (Electron documents this), so every
  // e2e spec put a full-screen app on the primary display. The window is already constructed at the
  // work-area size, so the renderer still lays out at full size without it.
  if (windowPresentation.showWindow) mainWindow.maximize()

  // Nothing is shown in a headless (e2e) run - see window-presentation for why the suite needs that on
  // macOS, where Playwright cannot make an Electron app headless and there is no xvfb to hide it behind.
  // The renderer has already loaded and painted by now either way, which is all Playwright drives.
  mainWindow.on('ready-to-show', () => {
    if (windowPresentation.showWindow) mainWindow.show()
    // Saved data that would not open was kept aside at start-up: say so, and offer it back.
    void import('./database-recovery-dialog').then(({ showDatabaseRecovery }) =>
      showDatabaseRecovery(mainWindow)
    )
  })

  const rendererTarget =
    is.dev && process.env['ELECTRON_RENDERER_URL']
      ? process.env['ELECTRON_RENDERER_URL']
      : rendererHtmlPath()
  let rendererLoadAttempt = 0
  let rendererLoadRetry: NodeJS.Timeout | undefined

  const loadRenderer = async (): Promise<void> => {
    rendererLoadAttempt += 1
    try {
      if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
        await mainWindow.loadURL(rendererTarget)
      } else {
        await mainWindow.loadFile(rendererTarget)
      }
      writeDiagnosticLog('renderer', 'load.completed', {
        attempt: rendererLoadAttempt,
        target: rendererTarget
      })
    } catch (error) {
      writeDiagnosticLog(
        'renderer',
        'load.rejected',
        {
          attempt: rendererLoadAttempt,
          target: rendererTarget,
          error: error instanceof Error ? error.message : String(error)
        },
        'error'
      )
      if (rendererLoadAttempt >= 3 || mainWindow.isDestroyed()) return
      rendererLoadRetry = setTimeout(() => void loadRenderer(), 1_000)
    }
  }

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, code, description, validatedURL, isMainFrame) => {
      if (!isMainFrame) return
      writeDiagnosticLog(
        'renderer',
        'load.failed',
        { code, description, url: validatedURL },
        'error'
      )
    }
  )
  // A crashed or killed window would stay black: log why and load it again.
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    writeDiagnosticLog('renderer', 'process.gone', { ...details }, 'error')
    if (details.reason === 'clean-exit' || mainWindow.isDestroyed()) return
    mainWindow.webContents.reload()
  })
  // On a Mac the app stays open without its window, and the reply goes on.
  if (process.platform !== 'darwin')
    saveRepliesBeforeClosing(mainWindow, {
      leaving: () => engineUnloaded,
      lastWindow: () => BrowserWindow.getAllWindows().length === 1,
      quit: () => app.quit()
    })
  mainWindow.on('closed', () => {
    if (rendererLoadRetry) clearTimeout(rendererLoadRetry)
  })

  mainWindow.webContents.on('before-input-event', (event, input) => {
    // Back and Forward off macOS: the View menu's Ctrl+[ accelerator does not reliably fire on Linux
    // while the menu bar is hidden, so catch the keys here. Super+[ is the Mac habit (Cmd sits where
    // Super is; Toshy turns it into Ctrl+[), and Alt+Left/Right is the Linux and Windows standard.
    if (process.platform !== 'darwin' && input.type === 'keyDown' && !input.shift) {
      const bracketModifier = (input.control || input.meta) && !input.alt
      const arrowModifier = input.alt && !input.control && !input.meta
      const direction =
        (bracketModifier && input.code === 'BracketLeft') ||
        (arrowModifier && input.key === 'ArrowLeft')
          ? 'back'
          : (bracketModifier && input.code === 'BracketRight') ||
              (arrowModifier && input.key === 'ArrowRight')
            ? 'forward'
            : null
      if (direction) {
        event.preventDefault()
        mainWindow.webContents.send('navigate:history', direction)
        return
      }
    }
  })

  // The default macOS menu owns Cmd+- ("Zoom Out") and handles it before the window sees the key,
  // and its zoom items do not save the level. The View menu's zoom items run the same saved zoom
  // as the keys, the mouse wheel and Settings > UI (window-zoom.ts).
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
      { role: 'fileMenu' },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          // The app's own Back and Forward: every screen is a history entry.
          {
            label: 'Back',
            accelerator: 'CmdOrCtrl+[',
            click: (_item: unknown, window: unknown): void => {
              if (window instanceof BrowserWindow && !window.isDestroyed())
                window.webContents.send('navigate:history', 'back')
            }
          },
          {
            label: 'Forward',
            accelerator: 'CmdOrCtrl+]',
            click: (_item: unknown, window: unknown): void => {
              if (window instanceof BrowserWindow && !window.isDestroyed())
                window.webContents.send('navigate:history', 'forward')
            }
          },
          { type: 'separator' },
          { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => stepWindowZoom(1) },
          { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => stepWindowZoom(-1) },
          { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => stepWindowZoom(0) },
          { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      },
      { role: 'windowMenu' }
    ])
  )

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  await loadRenderer()
}

// The menu-bar (Tray) control surface for always-on capture (pause/resume +
// recalibrate) is a pro feature — pro's activateMain builds it. The free build
// has no tray.

// Only one instance may run: a second instance would share os.tmpdir() and the
// meetings DB, so its orphan-recovery could adopt/kill the first instance's LIVE
// recorder. Asking for the lock hands this launch's arguments to the first copy, which
// shows its window; then this copy ends on the spot. Never app.quit() here: our own
// before-quit holds a quit back to tidy up, and all of startup would run meanwhile.
const isolatedEvidenceInstance = mayUseIsolatedEvidenceInstance(process.env, tmpdir())
if (!isolatedEvidenceInstance && !app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  // The main window, never another one (a hidden computer-use supervisor stays alive after its
  // task). With the main window closed, a link or a second launch opens it again.
  const focusExistingWindow = (): void => {
    const win = getMainWindow()
    if (!win) {
      // A second launch during the unlock wait must not open the database before its key is back:
      // startup opens the window itself once the wait ends.
      if (app.isReady() && databaseUnlockWaitDone()) void createWindow()
      return
    }
    if (win.isMinimized()) win.restore()
    if (windowPresentation.showWindow) {
      if (!win.isVisible()) win.show()
      win.focus()
    }
  }
  // Windows and Linux deliver an offgrid:// link to the running app as a second instance.
  // A launch with an --action= argument (a desktop shortcut for quick paste) is handled by its feature
  // and must not pull the main window over the app the person is in.
  app.on('second-instance', (_event, argv) => {
    // Opened again while it is still quitting: this copy can't come back, so a new one starts after it.
    // An update being installed already starts one.
    if (quitting) {
      if (!isBackgroundLaunch(argv) && !updatedAppIsStarting()) requestApplicationRelaunch(app)
      return
    }
    if (!isBackgroundLaunch(argv)) focusExistingWindow()
    handOverShareLink(
      argv.find((arg) => arg.startsWith('offgrid://')),
      showMeetings
    )
  })
  // offgrid:// opens or focuses the app (the browser extension's "Open Off Grid"). The only link that
  // is read is a share link (a Vault item or a meeting, share-link.ts): it is shown to the person, who decides
  // whether to open and save it. Nothing is fetched or saved by the link itself, so a web page can still
  // do no more than bring the app forward and offer a share.
  // Only an installed build claims the scheme; a dev run would take it from the installed app.
  if (app.isPackaged && !isolatedEvidenceInstance) app.setAsDefaultProtocolClient('offgrid')
  app.on('open-url', (event, url) => {
    event.preventDefault()
    focusExistingWindow()
    handOverShareLink(url, showMeetings)
  })
}

// Windows this file does not own must obey the same answer. pro opens several that call show()+focus()
// themselves - the clipboard quick-open popup, the tray and CRM notification surfaces, the meeting notice -
// so hiding only the main window left a headless run still stealing the keyboard, once per spec that touches
// them. Making every window non-focusable is the technique pro's dictation overlay already uses deliberately
// (pro/main/dictation/overlay.ts: non-focusable + showInactive, so the user's target app keeps the keys);
// here it is applied to all of them, from the one place that knows the launch is headless.
//
// Visibility is deliberately left alone. Popups stay visible and their isVisible()-gated logic keeps working,
// which is what lets the clipboard quick-open journey pass headless - it just cannot take focus any more.
if (!windowPresentation.showWindow) {
  app.on('browser-window-created', (_event, win) => {
    win.setFocusable(false)
  })
}

function startServerOnlyMode(): void {
  writeDiagnosticLog('gateway', 'server-only.started', { port: 7878 })
  // This run's own gateway mode and requests at once (--gateway-mode / --gateway-clients, or
  // OFFGRID_GATEWAY_MODE / OFFGRID_GATEWAY_CLIENTS). Used for this run; saved settings are kept.
  const override = parseGatewayLaunchOverride(process.argv, process.env)
  for (const value of override.invalid)
    writeDiagnosticLog('gateway', 'server-only.flag_ignored', { value }, 'warn')
  // Headless startup skips setupIPC, which activates the pack for the desktop UI.
  performancePack.activate()
  if (process.platform === 'darwin' && app.dock) {
    try {
      app.dock.hide()
    } catch {
      /* ignore */
    }
  }
  // These asynchronous starts report failures through their promises.
  startModelServer().catch((e) => console.error('[gateway] start failed', e))
  void import('./llm').then(({ llm }) => {
    if (override.mode !== undefined || override.clients !== undefined) {
      llm.setGatewayLaunchOverride({
        ...(override.mode !== undefined ? { mode: override.mode } : {}),
        ...(override.clients !== undefined ? { clients: override.clients } : {})
      })
      writeDiagnosticLog('gateway', 'server-only.gateway_mode', {
        mode: llm.gatewayMode(),
        clients: llm.gatewayClients() ?? 'auto'
      })
    }
    return llm
      .init()
      .then(() => applyHeadlessSpeedSettings())
      .catch((err) => console.error('[gateway] LLM init failed', err))
  })
}

/** The headless server has no settings panel. --fastest-settings (or OFFGRID_FASTEST_SETTINGS=1)
 *  turns on "Use fastest settings", as the button does; without it, an install already on them
 *  stays current as the hardware or model changes. */
async function applyHeadlessSpeedSettings(): Promise<void> {
  const best = await import('./best-settings')
  if (process.argv.includes('--fastest-settings') || process.env.OFFGRID_FASTEST_SETTINGS === '1') {
    const { plan } = await best.applyBestSettings()
    writeDiagnosticLog('gateway', 'server-only.fastest_settings', {
      speculativeDecoding: plan.chat.speculativeDecoding
    })
  } else {
    await best.prepareBestSettingsOnStartup()
  }
}

// Every session, the in-app browser's too, before it has a page to check.
app.on('session-created', (created) => useOwnDictionaries(app, created))

app.whenReady().then(async () => {
  // Server-only: run the gateway headless (see below). Read once: the unlock wait needs it too.
  const serverOnly =
    process.argv.includes('--server-only') || process.env.OFFGRID_SERVER_ONLY === '1'
  // A locked keychain must never look like an empty app: wait for the key before anything opens the DB.
  await (await import('./database-recovery-dialog')).waitForDatabaseUnlock({ headless: serverOnly })
  // Engines a crashed or force-quit run left behind still hold GPU memory (a stale 35B chat
  // engine is 30+ GB); reclaim them before this run starts its own.
  try {
    ;(await import('./kill-orphan-port')).reapOrphanedAppEngines()
  } catch (error) {
    console.warn('[orphan] engine sweep failed', error)
  }
  // Windows and Linux start the app with the offgrid:// link as an argument.
  handOverShareLink(
    process.argv.find((arg) => arg.startsWith('offgrid://')),
    showMeetings
  )
  // A Team-mode gateway keeps the machine awake while it serves clients.
  setGatewayPowerBlocker(powerSaveBlocker)
  // The gateway listens on the network or on this computer only, as the Gateway screen's switch says.
  ;(await import('./gateway-network')).connectGatewayNetworkSetting()
  // The NVIDIA and Intel NPU driver versions decide which CUDA and NPU engines may run; read them off the
  // startup path.
  void import('./nvidia-driver')
    .then(async ({ readDrivers }) => {
      await readDrivers()
      ;(await import('./backend-facts')).invalidateBackendFacts()
    })
    .catch((error: unknown) => console.warn('[gpu-drivers] read failed', error))
  // A chat model downloaded on a machine whose Intel NPU can run it is compiled for the NPU in the background.
  if (process.platform === 'win32')
    (await import('./llm/prepare-downloaded')).prepareDownloadedModels()
  ;(await import('./model-activation-request')).useFirstChatModelWhenItLands()
  const { cleanupMovedModelStorage } = await import('./model-storage-move')
  const { modelsDir } = await import('./runtime-env')
  restoreCanonicalProductName()
  initializeAIRequestLogs()
  try {
    const { startEmbeddingIndexRebuild } = await import('./embedding-index-rebuild')
    void startEmbeddingIndexRebuild().catch((error) =>
      console.error('[embeddings] index rebuild failed', error)
    )
  } catch (error) {
    console.error('[embeddings] index preparation failed', error)
  }

  // Server-only (headless) mode: boot just the multimodal gateway + LLM runtime,
  // no window / tray / capture / CRM loops. Lets the gateway be deployed on its
  // own — `<app-binary> --server-only` (or OFFGRID_SERVER_ONLY=1) — while still
  // reusing the Electron-built native binaries. First step toward a standalone
  // gateway CLI (see docs/GATEWAY_SPINE.md "externalize later").
  if (serverOnly) {
    startServerOnlyMode()
    return // skip window, tray, IPC, capture, connectors — gateway only
  }

  writeDiagnosticLog('app', 'services.initializing')

  // One-time, idempotent cleanup of the old "My Memories" AI-chat imports.
  try {
    purgeLegacyChatImports()
  } catch (e) {
    console.warn('[startup] legacy purge failed', e)
  }

  // Dock icon = the Off Grid AI green chip logo (in dev macOS otherwise shows the
  // default Electron icon; the packaged build uses build/icon from electron-builder).
  if (process.platform === 'darwin' && app.dock) {
    try {
      // Out of the Dock entirely in a headless run: an app with a Dock tile still becomes the frontmost
      // application, which is the half of the interruption that is not the window itself.
      if (!windowPresentation.showInDock) {
        app.dock.hide()
      } else {
        const dockImg = nativeImage.createFromPath(icon)
        if (!dockImg.isEmpty()) app.dock.setIcon(dockImg)
      }
    } catch (e) {
      console.warn('[dock] setIcon failed', e)
    }
  }

  // Serve local capture screenshots + entity photos + meeting videos to the
  // renderer (file:// is blocked there). We answer HTTP Range ourselves so <video>
  // can seek large recordings: a Range request gets 206 + Content-Range; a plain
  // request gets 200 + Accept-Ranges so the player learns it can seek.
  //
  // The subtle part: on every seek the player CANCELS the in-flight body. We must
  // tear the file stream down SILENTLY — never call controller.error/close after a
  // cancel — otherwise Chromium treats the seek as a failed load and resets to 0:00.
  // (net.fetch(file://) sidesteps this but doesn't honour Range, so seeking is dead.)
  // Only serve files inside the app's own media dirs — this scheme is reachable
  // from the renderer, so serving an arbitrary decoded path would be a local-file
  // read primitive. isPathAllowed is symlink-safe (canonicalizes both sides).
  // NOTE: keep this in sync with the dirs the renderer requests over ogcapture://.
  // 'generated-images' + 'style-thumbs' were missing, so every image-gen output and
  // every style-picker thumbnail 403'd and rendered as a broken image.
  const ogCaptureRoots = localMediaRoots(app.getPath('userData'), resourceDirs())
  protocol.handle('ogcapture', async (request) => {
    try {
      // Parsed, not sliced: a Windows drive letter lands in the URL's host and loses its colon, so
      // slicing produced `C/Users/…` and every preview 404'd on that platform alone.
      const requestedPath = capturePathFromUrl(request.url)
      return serveCaptureFile(requestedPath, ogCaptureRoots, request.headers.get('Range'))
    } catch {
      return new Response(null, { status: 400 })
    }
  })

  // Model-generated executable documents use a separate opaque origin and their
  // own response CSP. The trusted renderer never receives their inline/eval grants.
  protocol.handle('ogartifact', (request) => serveArtifactPreview(request.url))

  // Meeting recorder: grant SYSTEM AUDIO (loopback) for getDisplayMedia so the
  // recorder can capture remote participants on macOS 13+ via ScreenCaptureKit.
  // Audio stays on device; this only fires when the renderer explicitly records.
  try {
    session.defaultSession.setDisplayMediaRequestHandler(
      async (_request, callback) => {
        try {
          const { getCaptureSources } = await import('./vision/capture-sources')
          const sources = await getCaptureSources({ types: ['screen'] })
          // Multi-monitor: record the display the user is actually on (cursor),
          // not an arbitrary sources[0].
          let pick = sources[0]
          try {
            const disp = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
            const m = sources.find((s) => s.display_id === String(disp.id))
            if (m) pick = m
          } catch {
            /* single display */
          }
          if (!pick) return callback({})
          callback({ video: pick, audio: 'loopback' })
        } catch {
          callback({})
        }
      },
      { useSystemPicker: false }
    )
  } catch (e) {
    console.warn('[meetings] display-media handler setup failed', e)
  }

  // Grant microphone access for in-app voice input (STT). The OS still gates the
  // actual mic behind its own prompt (NSMicrophoneUsageDescription); this just
  // lets the renderer's getUserMedia request through Electron's permission layer.
  try {
    installMediaPermissionHandler(session.defaultSession)
  } catch (e) {
    console.warn('[voice] permission handler setup failed', e)
  }

  // NOTE: Accessibility is a Pro permission for global input/text insertion — the
  // free build never asks for it. Screen capture itself is owned by pro/focus.ts.

  // Set app user model id for Windows notifications/taskbar grouping.
  electronApp.setAppUserModelId('co.getoffgridai.desktop')

  // Native About panel branding (macOS / Linux).
  try {
    app.setAboutPanelOptions({
      applicationName: PRODUCT_NAME,
      applicationVersion: app.getVersion(),
      copyright: 'Off Grid AI — private, on-device AI',
      website: withUtm('https://getoffgridai.co', 'about-panel')
    })
  } catch {
    /* not supported on this platform */
  }

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  installIpcDiagnostics(ipcMain)
  applicationShutdown.register({
    name: 'startup:status-ipc',
    shutdown: registerStartupStatusIpc()
  })

  // The cached entitlement is the only asynchronous decision that must precede the shell. It is
  // local and fail-closed: if it misses the bound, Pro stays unavailable until the provider lands.
  await runStartupStage({
    name: 'pro.entitlement.load-cached',
    deadlineMs: 5_000,
    required: true,
    lateEffect: 'keep',
    run: () => loadProEntitlementProvider()
  })
  initLicensing()
  setupLicenseIpc()
  setupUiMotionIpc()
  setupWindowZoom()
  const entitlementRefresh = setInterval(() => {
    refreshCachedProEntitlement()
    void revalidateProEntitlement('foreground')
  }, PERSONAL_MESH_ENTITLEMENT_REVALIDATION_INTERVAL_MS)
  entitlementRefresh.unref()
  applicationShutdown.register({
    name: 'pro:entitlement-refresh',
    shutdown: () => clearInterval(entitlementRefresh)
  })
  // Keeps planner statistics current as capture history grows (and covers Pro tables).
  const plannerStats = setInterval(optimizeDB, 6 * 60 * 60 * 1000)
  plannerStats.unref()
  applicationShutdown.register({
    name: 'core:db-optimize',
    shutdown: () => clearInterval(plannerStats)
  })

  await runStartupStage({
    name: 'core.ipc',
    deadlineMs: 10_000,
    required: true,
    lateEffect: 'guard',
    run: ({ commit }) =>
      commit('core.ipc.handlers', () => {
        setupIPC()
        setupRagIPC()
        setupMcpIpc()
        registerNativeActionTools(registerToolExtension)
        setupDesktopBackupIPC()
        ipcMain.handle('media:url', (_event, absPath: string) => mediaUrlFor(absPath))
      })
  })

  // Opt-in analytics. Registered before the window loads: the preload reads consent synchronously.
  // Nothing is sent, and no client exists, until the user opts in.
  try {
    installAnalytics({
      registerShutdown: (owner) => applicationShutdown.register(owner),
      freeMemoryMB: () => liveMemory().availableMB
    })
    registerCoreAnalyticsSources()
    // Video is on when a local video model is active or a remote server's video model is picked.
    registerFeatureSnapshotSource(async () => ({
      video_generation: Boolean(
        (await import('./generated-videos/status')).videoGenerationStatus().active
      )
    }))
  } catch (error) {
    console.error('[analytics] install failed', error)
  }

  // These registrations are independent. They load together, and each failure remains isolated.
  await runIndependentStartupStages([
    {
      name: 'actions.ipc',
      deadlineMs: 10_000,
      lateEffect: 'guard',
      run: ({ commit }) =>
        import('./actions/actions-ipc').then((module) =>
          commit('actions.ipc.handlers', module.registerActionsIpc)
        )
    },
    {
      name: 'workspace.ipc',
      deadlineMs: 10_000,
      lateEffect: 'guard',
      run: ({ commit }) =>
        import('./workspace/ipc').then((module) =>
          commit('workspace.ipc.handlers', module.registerWorkspaceIpc)
        )
    },
    {
      name: 'browser.view.ipc',
      deadlineMs: 10_000,
      lateEffect: 'guard',
      run: ({ commit }) =>
        import('./browser/browser-host').then((module) =>
          commit('browser.view.ipc.handlers', module.registerBrowserViewIpc)
        )
    },
    {
      name: 'vision.ipc',
      deadlineMs: 10_000,
      lateEffect: 'guard',
      run: ({ commit }) =>
        import('./vision/vision-controller').then((module) =>
          commit('vision.ipc.handlers', module.registerVisionIpc)
        )
    },
    {
      name: 'vision.supervisor-window',
      deadlineMs: 10_000,
      lateEffect: 'guard',
      run: ({ commit }) =>
        import('./vision/supervisor-window').then((module) =>
          commit('vision.supervisor-window.handlers', module.registerSupervisorWindowIpc)
        )
    },
    {
      name: 'tasks.history.ipc',
      deadlineMs: 10_000,
      lateEffect: 'guard',
      run: ({ commit }) =>
        import('./tasks/task-history-ipc').then((module) =>
          commit('tasks.history.ipc.handlers', module.registerTaskHistoryIpc)
        )
    }
  ])

  // Start optional Pro registration before the renderer loads. The activation
  // code yields between feature groups, so the shell can load at the same time,
  // while Pro IPC handlers still get a head start before the renderer mounts.
  const proFeaturesStartup = runStartupStage({
    name: 'pro.features.load',
    deadlineMs: 30_000,
    lateEffect: 'keep',
    run: () => loadProFeaturesMain()
  })

  await createWindowAndScheduleModelStorageCleanup(createWindow, () =>
    cleanupMovedModelStorage(app.getPath('userData'), modelsDir())
  )
  reportAppOpened()

  // loadURL/loadFile resolves after the renderer finishes loading. Give Electron
  // one more event-loop turn to present that frame before optional main-process
  // imports and local-model startup begin competing for CPU and memory.
  await new Promise<void>((resolve) => setImmediate(resolve))

  // Features that show something beside the main window (Pro's desktop companion) start now.
  if (windowPresentation.showWindow) callHook(HOOKS.mainWindowShown)

  // Network checks, model work, and optional services now run beside the visible shell.
  void runIndependentStartupStages([
    {
      name: 'pro.entitlement.revalidate',
      deadlineMs: 30_000,
      lateEffect: 'keep',
      run: () => revalidateProEntitlement('launch')
    },
    {
      name: 'models.gateway.start',
      deadlineMs: 30_000,
      lateEffect: 'keep',
      run: () => startModelServer()
    },
    {
      name: 'media.server.start',
      deadlineMs: 10_000,
      lateEffect: 'keep',
      run: () => startMediaServer()
    },
    {
      name: 'modalities.runtime.register',
      deadlineMs: 30_000,
      lateEffect: 'guard',
      run: async ({ commit }) => {
        const [{ ttsRuntime }, { imageRuntime }, { sttRuntime }] = await Promise.all([
          import('./tts'),
          import('./imagegen'),
          import('./transcription/select')
        ])
        commit('modalities.runtime.registrations', () => {
          registerRuntime(ttsRuntime)
          registerRuntime(imageRuntime)
          registerRuntime(sttRuntime)
          // An image job frees the task engines' memory; they start again on their next use.
          modalityQueue.registerEvictable('grounding', {
            evict: async () =>
              (await import('./vision/grounder-runtime')).grounderRuntime.shutdown()
          })
          modalityQueue.registerEvictable('decision', {
            evict: async () =>
              (await import('./accessibility/decision-runtime')).decisionRuntime.shutdown()
          })
        })
      }
    },
    {
      name: 'models.projector.reconcile',
      deadlineMs: 15_000,
      lateEffect: 'keep',
      run: () => import('./models-manager').then((module) => module.reconcileActiveModelProjector())
    },
    {
      name: 'updater.ipc',
      deadlineMs: 15_000,
      lateEffect: 'guard',
      run: ({ commit }) =>
        import('./updater').then((module) =>
          commit('updater.ipc.handlers', () => {
            module.registerUpdateIpc()
            if (!is.dev) module.startAutoUpdates()
          })
        )
    },
    {
      name: 'linux.launchers.repair',
      deadlineMs: 15_000,
      lateEffect: 'keep',
      run: async () => {
        if (process.platform !== 'linux' || !process.env.APPIMAGE) return
        const { repairAppImageLaunchers } = await import('./linux-launcher-repair')
        await repairAppImageLaunchers()
      }
    }
  ])

  // Text-model preparation registers the chat engine and applies its best settings. It does not
  // load the model: the engine loads on its first use, so an idle app holds no model memory.
  void (async () => {
    await proFeaturesStartup
    await new Promise<void>((resolve) => setImmediate(resolve))
    await runStartupStage({
      name: 'models.text.prepare',
      // No model loads here; the settings check reads the model file headers only.
      deadlineMs: 60_000,
      lateEffect: 'keep',
      run: async () => {
        const { llm } = await import('./llm')
        registerRuntime(llm.runtime)
        const { installEngineResumeHealth, registerResumeHealthTarget } =
          await import('./engine-resume-health')
        registerResumeHealthTarget({
          id: 'chat',
          shouldBeRunning: () => llm.shouldBeRunning(),
          healthCheck: () => llm.healthCheck(),
          restart: () => llm.restartSameModel()
        })
        const [{ embeddings }, { ttsRuntime }, { grounderRuntime }, { decisionRuntime }] =
          await Promise.all([
            import('./embeddings'),
            import('./tts'),
            import('./vision/grounder-runtime'),
            import('./accessibility/decision-runtime')
          ])
        for (const [id, runtime] of [
          ['grounding', grounderRuntime],
          ['decision', decisionRuntime]
        ] as const) {
          registerResumeHealthTarget({
            id,
            shouldBeRunning: () => runtime.shouldBeRunning(),
            healthCheck: () => runtime.health(),
            restart: () => runtime.restart()
          })
        }
        // A helper that died while asleep restarts on its next request; restart a running one
        // so it does not hold a lost GPU context.
        const voice = {
          get isRunning(): boolean {
            return (ttsRuntime.footprintMB?.() ?? 0) > 0
          },
          restart: async () => ttsRuntime.evict()
        }
        for (const [id, helper] of [
          ['search', embeddings],
          ['voice', voice]
        ] as const) {
          registerResumeHealthTarget({
            id,
            shouldBeRunning: () => helper.isRunning,
            healthCheck: async () => !helper.isRunning,
            restart: () => helper.restart()
          })
        }
        const disposeResumeHealth = installEngineResumeHealth()
        app.once('will-quit', disposeResumeHealth)
        applyQueueConfig(modalityQueue, readQueueConfig(getSetting))
        // Models stay loaded while they fit live memory; the queue frees only what it must.
        modalityQueue.setMemoryProbe(liveMemory)
        // Before the first launch, so a fresh install starts on its fastest settings.
        await import('./best-settings')
          .then((m) => m.prepareBestSettingsOnStartup())
          .catch((error: unknown) => console.warn('[best-settings] startup check failed', error))
      }
    })
  })()

  // Demo seeding already runs beside the shell. Keep its existing persistence semantics instead of
  // pretending an in-progress database write can be cancelled by a timer.
  if (process.env.OFFGRID_SEED) {
    void import('./dev-seed')
      .then((module) => module.seedDemo(process.env.OFFGRID_SEED === 'force'))
      .catch((error) => console.error('[seed]', error))
  }

  // Development: the Web Use task list runner (src/main/browser/web-use-bench.ts).
  if (process.env.OFFGRID_WEBUSE_BENCH) {
    setTimeout(() => {
      void import('./browser/web-use-bench').then(({ startWebUseBench }) =>
        startWebUseBench().catch((e) => console.error('[web-use][bench] failed', e))
      )
    }, 15_000)
  }

  // Downloads a quit or crash cut off carry on by themselves from their partial files.
  setTimeout(() => {
    void import('./models-manager')
      .then((models) => {
        const resumed = models.resumeInterruptedDownloads((progress) =>
          BrowserWindow.getAllWindows().forEach((window) =>
            window.webContents.send('model:download-progress', progress)
          )
        )
        if (resumed.length) console.warn('[models.download] resumed', resumed.length)
      })
      .catch((error) => console.error('[models.download] resume failed', error))
  }, 5_000).unref()

  // Saved model servers: read their model lists again, so what each model can do stays current.
  setTimeout(() => {
    void import('./vision/remote-vision-server')
      .then((remote) => remote.refreshRemoteServerCatalogs())
      .catch((error) => console.error('[remote] catalog refresh failed', error))
  }, 20_000).unref()

  // Document caches no chat uses any more go after 30 days; well after startup, off the hot path.
  setTimeout(() => {
    void import('./documents').then((documents) => documents.collectDocumentGarbage())
  }, 120_000).unref()

  // Background index work, once start-up has settled, a short slice at a time: full-text indexes
  // built by an older schema are rebuilt beside the old ones (which keep answering until each
  // rebuild finishes), and rows that predate the memory-search triggers are queued for embedding.
  const indexWork = setTimeout(() => {
    void import('./records')
      .then((records) => records.ensureRecordSchema())
      .catch((error: unknown) => console.error('[search index] schema check failed', error))
      .finally(startIndexRebuilds)
  }, 15_000)
  indexWork.unref()
  // Embed the memory-search backlog (records queued by their tables' triggers): once shortly after
  // launch, then every few minutes for what was added since. Core owns this, so builds without
  // Pro index chats and people too.
  const embedBacklog = (): void => {
    void import('./records')
      .then((records) =>
        records.embedRecordBacklog((progress) => {
          if (progress.remaining % 200 === 0)
            console.log(`[search index] ${progress.done} embedded, ${progress.remaining} left`)
        })
      )
      .catch((error: unknown) => console.error('[search index]', error))
  }
  const firstEmbed = setTimeout(embedBacklog, 20_000)
  firstEmbed.unref()
  const embedTimer = setInterval(embedBacklog, 5 * 60_000)
  embedTimer.unref()
  applicationShutdown.register({
    name: 'core:background-indexing',
    shutdown: () => {
      clearTimeout(indexWork)
      clearTimeout(firstEmbed)
      clearInterval(embedTimer)
      stopIndexRebuilds()
    }
  })

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow()
  })
  app.on('browser-window-focus', () => {
    refreshCachedProEntitlement()
    void revalidateProEntitlement('foreground')
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Cleanly tear down the chat engine on quit so llama-server doesn't linger holding the model port
// (which blocked launching LM Studio without a reboot). Defer the actual quit until the engine is
// terminated (SIGTERM → SIGKILL if it hangs on a Metal/GGML shutdown abort), then quit for real.
let engineUnloaded = false
let quitting = false
/** The engine gets 9 seconds to free the model. A quit never waits much longer than that. */
const UNLOAD_WITHIN_MS = 12_000
const SAVE_WITHIN_MS = 3_000
app.on('before-quit', (event) => {
  if (engineUnloaded) {
    return
  }
  event.preventDefault()
  // Asked again while the first request is still tidying up: that one quits.
  if (quitting) return
  quitting = true
  hideWindowsForQuit(app, BrowserWindow.getAllWindows())
  void (async () => {
    // Stop the agent browser first so a playing video's audio dies immediately,
    // not whenever the process finally exits.
    try {
      const { disposeBrowserHost } = await import('./browser/browser-host')
      disposeBrowserHost()
    } catch {
      /* best-effort — never block quit */
    }
    try {
      const { llm } = await import('./llm')
      const { repliesSaved } = await import('./chat-stream-state')
      // Each chat saves what its reply has so far.
      const saved = repliesSaved(UNLOAD_WITHIN_MS + SAVE_WITHIN_MS)
      stopEveryReply()
      const waited = new Promise<void>((resolve) => setTimeout(resolve, UNLOAD_WITHIN_MS).unref())
      await Promise.race([llm.close(), waited])
      const late = new Promise<void>((resolve) => setTimeout(resolve, SAVE_WITHIN_MS).unref())
      await Promise.race([saved, late])
    } catch {
      /* best-effort — quit regardless so the app never hangs on exit */
    }
    try {
      const { grounderRuntime } = await import('./vision/grounder-runtime')
      await grounderRuntime.shutdown()
    } catch {
      /* best-effort — quit regardless so the app never hangs on exit */
    }
    try {
      // Document indexing first: it feeds the embedding worker. Progress is stored; it resumes.
      const { shutdownDocuments } = await import('./documents')
      await shutdownDocuments()
    } catch {
      /* best-effort — quit even if document cleanup fails */
    }
    try {
      const { embeddings } = await import('./embeddings')
      await embeddings.shutdown()
    } catch {
      /* best-effort — quit even if embedding cleanup fails */
    }
    try {
      // Last, as everything above runs on it. Windows leaves the engine's own programs running when
      // the app ends before they have been stopped.
      const late = new Promise<void>((resolve) => setTimeout(resolve, UNLOAD_WITHIN_MS).unref())
      await Promise.race([stopOgai(), late])
    } catch {
      /* best-effort — quit even if the engine does not stop cleanly */
    }
    engineUnloaded = true
    // Buffered diagnostics are written now rather than lost with the process. Bounded, so a
    // stalled disk delays quit by at most the flush timeout.
    await flushDiagnosticLog()
    // A clean quit: clear the in-flight marker and send queued analytics (bounded by the client).
    await analytics()
      .shutdown()
      .catch(() => {})
    commitApplicationRelaunch(app)
    app.quit()
  })()
})
