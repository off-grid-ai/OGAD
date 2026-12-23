import { resolve } from 'path'
import { existsSync } from 'fs'
import { defineConfig } from 'vitest/config'
import { createVitestProjects } from './src/main/__tests__/vitest-projects'
import { assetPathPlugin } from './scripts/config/vitest-asset-plugin'
import { DurationSequencer } from './scripts/config/vitest-duration-sequencer'

// The pro/ submodule is present in the working tree when you have access, absent
// otherwise (and in a fork CI without the cross-repo token). Only enforce the
// pro-specific threshold group when pro is actually checked out, so a core-only
// run measures + gates core alone instead of erroring on an empty pro/** glob.
const hasPro = existsSync(resolve(__dirname, 'pro/tsconfig.json'))
// CI and the pre-push hook merge this report with the DB and optional e2e reports, then
// gate only the lines this branch adds. The fast suite is one input to that aggregate,
// so applying the whole-tree floor here would stop before the complementary reports run.
const usesAggregateCoverageGate = process.env.OFFGRID_AGGREGATE_COVERAGE === '1'
// The pro test globs are gated the same way the pro thresholds already are:
// a core-only checkout can carry stray pro/ files (this repo tracks a handful
// of pro test files with no implementations beside them), and collecting
// orphan tests fails the suite for everyone without desktop-pro access.
const productTestFiles = [
  'integration-tests/*.test.ts',
  'src/**/*.test.ts',
  'src/**/*.test.tsx',
  ...(hasPro ? ['pro/**/*.test.ts', 'pro/**/*.test.tsx'] : [])
]
const commonExcludes = ['e2e/**', 'node_modules/**', 'out/**']

// Unit + integration tests (fast, deterministic). The Playwright Electron E2E lives
// in e2e/ and runs via `npm run test:e2e`, NOT here.
//
// Coverage (npm run test:coverage) gates the TESTABLE surface: the pure, Electron-free
// decision logic the codebase deliberately extracts so it can be exercised in-process
// (see CLAUDE.md "pull the pure part out"). Electron/DB/native-bound shells are excluded
// because they can't be unit-tested directly — cover the logic you pulled out of them.
// The 85% floor is enforced here and on pre-push. `all: true` means a new pure module
// with no test drags the number down, so untested logic cannot sneak in.
export default defineConfig({
  // `?asset` imports resolve to the file's path, as electron-vite does in the app.
  plugins: [assetPathPlugin()],
  // Tests compile JSX against the same i18n runtime as the renderer build (electron.vite.config.ts).
  esbuild: { jsx: 'automatic', jsxImportSource: '@offgrid/i18n' },
  // Renderer path aliases, mirrored 1:1 from tsconfig.web.json `paths`. Without these
  // a .tsx render test cannot import any renderer module (electron-vite provides them
  // in the app build, but vitest has no tsconfig-paths plugin), so the *.test.tsx glob
  // above is inert until they exist. Additive only — no gate/threshold/include change.
  resolve: {
    // The i18n JSX runtime lives in the shared repo, which has no React: it must use this app's React.
    dedupe: ['react'],
    alias: {
      '@renderer': resolve(__dirname, 'src/renderer/src'),
      '@offgrid/core': resolve(__dirname, 'src'),
      '@offgrid/pro/main': resolve(__dirname, 'src/bootstrap/proStub.ts'),
      '@offgrid/pro/renderer': resolve(__dirname, 'src/bootstrap/proStub.ts'),
      '@offgrid/pro': resolve(__dirname, 'src/bootstrap/proStub.ts'),
      '@': resolve(__dirname, 'src/renderer/src')
    }
  },
  test: {
    // jsdom intentionally omits layout observers that real Chromium provides. Keep
    // those browser boundaries in one renderer harness so Radix-backed components
    // exercise the real product tree without every suite redefining the platform.
    setupFiles: ['src/renderer/src/__tests__/browser-boundaries.setup.ts'],
    // The session type is the host's, so a Wayland workstation sent capture through the portal
    // path the fakes do not cover while CI (no session) did not. Tests that exercise Wayland set
    // it themselves.
    env: { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '' },
    // The ui/* primitives come from @offgrid/operator-ui; inline it so the suite's
    // motion/react stub reaches those components as it reaches local ones.
    server: { deps: { inline: ['@offgrid/operator-ui'] } },
    // Locally the default (one worker per thread) takes the whole workstation on every
    // run and pre-push, starving the dev app, local models and other work. A quarter of
    // the threads keeps runs fast; CI machines are dedicated and keep the default.
    maxWorkers: process.env.CI ? undefined : '25%',
    // jsdom render tests (userEvent + waitFor over real DOM) and DB/crypto integration
    // tests exceed the default under parallel load. The full hosted coverage run
    // takes about three times the local test time; voice journeys can exceed 15s
    // there. Keep each UI wait bounded and allow 30s for the whole CI journey.
    testTimeout: process.env.CI && usesAggregateCoverageGate ? 30000 : 15000,
    // .ts = pure/main unit + integration tests (node env, the default). .tsx = renderer
    // component render tests, which opt into jsdom per-file via `// @vitest-environment jsdom`
    // so the default suite stays node-fast. (React render harness: jsdom + @testing-library/react.)
    // Two integration suites intentionally own the production llama port (:8439):
    // the gateway's real upstream seam and System Health's real managed-engine seam.
    // Keep them in one sequential project so ownership can never overlap across
    // Vitest workers. Packaging tests invoke electron-vite, which materializes one
    // temporary config
    // beside electron.vite.config.ts and needs the same CPU/memory as the application
    // build. Run them in a second project only after ordinary product tests finish;
    // otherwise coverage workers can starve the build past its timeout even when the
    // cross-process filesystem lock prevents config-file races.
    projects: createVitestProjects(productTestFiles, commonExcludes),
    // CI's --shard runs are balanced by recorded file run time (scripts/config/vitest-timings.json).
    sequence: { sequencer: DurationSequencer },
    coverage: {
      provider: 'v8',
      // Write the report even when a test FAILS. Without this, one flaky pro
      // test (the sandbox-only sync/ambient timing flakes) suppresses the whole
      // coverage report, leaving a stale coverage-final.json on disk - so the
      // new-code gate then measures thoroughly-tested files as 0% and blocks a
      // green branch. A failing test's own coverage is unaffected; every OTHER
      // test's coverage is still collected and written. The failing TEST still
      // fails the run; this only decouples "a test flaked" from "the coverage
      // report is missing". Mirrors vitest.db.config.ts.
      reportOnFailure: true,
      // all:true + an `include` of the LOGIC surface (.ts, both core src AND the pro
      // submodule) => every logic file is in the denominator whether or not a test imports
      // it, so untested modules show as 0% and are VISIBLE (previously all:false hid them -
      // pro/main had ~72 .ts files but only the imported ones counted, flattering the %).
      // Mirrors mobile's collectCoverageFrom(src + pro). UI (.tsx) is deliberately NOT here:
      // desktop covers rendered components via the Playwright e2e tour, not unit tests.
      all: true,
      include: ['src/**/*.ts', 'pro/**/*.ts'],
      // text-summary is the console line, json-summary powers the README badges.
      reporter: ['text', 'text-summary', 'json-summary', 'json'],
      // Excludes: (a) vendored/built code (not ours) and (b) native/DB/spawn/IPC-wiring
      // shells the default vitest runner CANNOT cover in-process - each covered by a real
      // alternative suite (test:db / smoke / e2e), not left untested. See
      // docs/FUNCTIONAL_TEST_STRATEGY.md.
      exclude: [
        '**/*.test.ts',
        '**/*.dbtest.ts',
        '**/__tests__/**',
        '**/*.d.ts',
        // Pro's Playwright journeys (pro/e2e) drive the built app; they are not product source.
        'pro/e2e/**',
        // Vendored / built - not our source (its own package builds + tests it).
        '**/dist/**',
        'packages/**',
        // Native-DB-bound: covered by the 103 tests in *.dbtest.ts via `npm run test:db`
        // (rebuilds better-sqlite3 for the node ABI); can't load the native module here.
        'src/main/database.ts',
        'src/main/rag/store.ts',
        // The actions runtime composition: Electron + app-DB wiring over tested,
        // injectable modules; covered by use-runtime.integration.dbtest.ts (real DB,
        // helper boundary mocked). Its pure seam (pickByPlatform) IS measured here.
        'src/main/actions/use-runtime.ts',
        // The rail hosts: the browser's WebContentsView + CDP debugger, and the
        // vision rail's screen capture + actuation + overlay, over the unit-
        // tested collector/driver/loop/guard/executor. A real display drives
        // them - the e2e tour and the real-machine pass, not this runner.
        'src/main/browser/browser-host.ts',
        'src/main/vision/vision-host.ts',
        // The floating supervisor NSPanel: BrowserWindow glue over the tested feed.
        'src/main/vision/supervisor-window.ts',
        // On-demand grounder swap: reloads llama-server with UI-TARS and back,
        // needs the multi-GB models on disk. Its decision (isGrounderActive) is
        // measured; the reload orchestration is exercised by the A/B run.
        'src/main/vision/grounder-loader.ts',
        // The accessibility rail's live host: get-windows I/O + the Swift helper
        // spawn + synthetic input + the Accessibility grant, over the unit-tested
        // parser/router/loop/target-picker. Driven on a real Mac (the T1f pass).
        'src/main/accessibility/ax-host.ts',
        // The shared synthetic-input adapter is measured here through its injected
        // NutApi boundary. Only loadActuation performs the optional native require;
        // the complete adapter contract runs without a display in the unit suite.
        // powershell.exe-spawning I/O shell (Windows-only twin of native-helper's
        // spawn side); its parsing is the shared parseHelperResponse, which is
        // covered. Exercised on a real Windows machine per WINDOWS_TEST_PLAN.md.
        'src/main/actions/win-powershell.ts',
        // SQLite settings shell; prompt registry and filling remain measured.
        'src/main/prompt-store.ts',
        // SQLite settings shell; policy is measured in runtime-residency-logic.ts.
        'src/main/runtime-residency.ts',
        // Native / subprocess-spawning I/O shells without coverage in this runner.
        // The resident SD server and Whisper CLI now have product tests here,
        // so their new runtime fallback paths are measured rather than excluded.
        'src/main/imagegen.ts',
        'src/main/mflux.ts',
        // Cross-platform orphan-port reaper: execSync(netstat/lsof/tasklist/ps) + process.kill
        // — an OS-boundary shell, verified by the real macOS/Windows run, not in-process.
        'src/main/kill-orphan-port.ts',
        'src/main/transcription/parakeet-cli.ts',
        'src/main/transcription/whisper-server.ts',
        'src/main/coreml-image.ts',
        // Entry/wiring that isn't logic (index barrels re-export; bootstrap boots Electron).
        'src/main/index.ts',
        // src/preload/** WAS excluded here as "wiring, exercised via e2e". It is unit-tested now
        // (src/preload/__tests__/preload-bridge.test.ts sweeps all 152 exposed methods and proves each one
        // reaches main), so excluding it would hide the one file whose failure mode - a method that forwards
        // nothing - is invisible to types and shows up only as a dead button in front of a user.
        // CORE native/IPC-wiring/entry shells (recon-classified): pure logic already
        // extracted to measured siblings (ipc-query-logic, search-ranking, model-sizing,
        // models/*, llm/*, licensing/*-logic, files-classify, tts-logic, etc.). These husks
        // register ipcMain handlers, spawn binaries, bind sockets, or call native/OS/network
        // APIs - not unit-coverable in-process; exercised via e2e / smoke / test:db.
        'src/main/ipc.ts', // ~100 ipcMain.handle registrations (logic → ipc-query-logic.ts)
        'src/main/tts-ipc.ts', // TTS handler wiring; real renderer → SQLite → worker seam runs in test:db
        'src/main/rag-ipc.ts',
        'src/main/mcp-ipc.ts',
        'src/main/license-ipc.ts',
        'src/main/llm.ts', // spawns llama-server; pure bits in llm/* (tested)
        'src/main/mcp.ts',
        'src/main/mcp-oauth.ts',
        'src/main/mcp-server.ts', // MCP tool registration; parseDataUrl extracted+tested
        // Connector DB/network orchestration; pure schema/result rules are measured separately.
        'src/main/tools/mcpConnectorToolExtension.ts',
        'src/main/updater.ts',
        'src/main/dev-seed.ts',
        'src/main/ocr.ts',
        // embeddings.ts and vectors.ts are no longer excluded: the embedding switch and the vector
        // table swap are tested against real files and a real LanceDB store.
        // permissions.ts is no longer excluded: it is unit-tested now, including the multicast probe's four
        // outcomes (delivered, refused, socket error, silent) - the socket-error case is the one that would
        // otherwise be an uncaught exception in main during setup, so it is worth measuring rather than
        // trusting to a run on real hardware.
        'src/main/rag/extractors.ts',
        'src/main/rag/index.ts', // orchestrator; buildProjectPrompt extracted → rag/prompt.ts
        'src/main/licensing/license-service.ts', // Keychain/IPC shell; isProActive → license-service logic exports (tested)
        'src/main/licensing/keygen-client.ts', // fetch shell; parsers extracted+tested
        'src/main/licensing/keygen-config.ts', // constants only
        'src/main/bootstrap/loadProFeaturesMain.ts', // dynamic-import loader; proEnabled() tested
        'src/main/search.ts', // DB orchestrator; ranking in search-ranking.ts (tested)
        'src/main/setup.ts', // model-recommendation orchestrator; fusion via tested model-sizing
        'src/main/models-manager.ts', // catalog/install/activate IO; logic in models/* (tested)
        'src/main/skills.ts', // fs CRUD shell; parsers → skills-parse.ts (tested)
        'src/main/tools.ts', // agentic loop (tools-stream.test.ts) + parsers (tools-parsers.ts)
        'src/main/files.ts', // upload IO; classifyUpload → files-classify.ts (tested)
        'src/main/tts.ts', // engine spawn; chooseVoice/parseServeLine → tts-logic.ts (tested)
        'src/main/data-privacy.ts',
        'src/main/artifacts.ts',
        'src/main/secrets.ts',
        // Renderer .ts that are pure IPC passthrough (no logic) or React hooks (e2e-covered).
        'src/renderer/src/lib/voiceApi.ts',
        'src/renderer/src/useMeetingRecorder.ts',
        // loadProFeaturesRenderer.ts is no longer in this list: it decides which half of the app switches on
        // at launch, which is a decision rather than passthrough, and it now has its own tests covering all
        // three outcomes and every way each fails.
        'src/bootstrap/proStub.ts',
        // PRO renderer IPC-passthrough API wrappers (no logic — mirror the core voiceApi rule).
        'pro/renderer/api.ts',
        'pro/renderer/vaultApi.ts',
        'pro/renderer/components/voice/voiceApi.ts',
        // PRO native/IPC-wiring/entry shells: the same class as core's excluded shells -
        // IPC registration, native ScreenCaptureKit/meeting bridges, OS text injection,
        // screen-capture watcher, network clients, the dev seeder, window/overlay glue.
        // Their pure logic lives in sibling modules that ARE measured (crm/*, dictation/*,
        // vault/*, lib/*, clipboard-*.ts). Exercised via e2e/integration, not unit.
        'pro/main/index.ts',
        'pro/main/**/*-ipc.ts',
        'pro/main/**/ipc.ts',
        'pro/main/meeting-native.ts',
        'pro/main/meeting-detect.ts',
        'pro/main/meeting-service.ts',
        'pro/main/meetings.ts',
        'pro/main/console.ts',
        'pro/main/google-rest.ts',
        // Core settings composition; IdentityService rules are measured in identity.ts.
        'pro/main/identity-store.ts',
        'pro/main/dev-seed.ts',
        'pro/main/services.ts',
        'pro/main/dictation/overlay.ts',
        'pro/main/dictation/controller.ts',
        // Recon-confirmed pro shells (logic already extracted+tested in siblings, or pure
        // native/window glue): clipboard.ts = BrowserWindow popup + ipcMain + globalShortcut
        // (logic in clipboard-store/search/file-write, tested); focus.ts = setInterval + native
        // activeWindow poll; hotkey/toggle.ts = globalShortcut register/unregister wrapper.
        'pro/main/clipboard.ts',
        'pro/main/focus.ts',
        'pro/main/dictation/hotkey/toggle.ts',
        'pro/main/crm/notify.ts', // pure Electron Notification shell (isSupported/new Notification/show) — no branchable logic

        // Renderer .tsx COMPONENTS are rendered-behavior surface, covered by the Playwright
        // e2e tour (npm run test:e2e) + targeted render tests (MemoryChat.image.test.tsx),
        // NOT unit coverage — their pure logic is extracted to measured .ts (lib/*, image-params,
        // message-persistence, chat-labels, image-intent). The coverage `include` is .ts-only by
        // design; this also drops any .tsx a render test transitively imports from the denominator
        // (a render test asserts the terminal artifact, it is not a unit-coverage vehicle).
        'src/renderer/src/**/*.tsx',
        'pro/renderer/**/*.tsx'
      ],
      thresholds: usesAggregateCoverageGate
        ? undefined
        : {
            // Uniform 80% floor across every metric. Set deliberately per the maintainer's call
            // (2026-08-05), down from 85: pro BRANCHES sit right on the old line (85.5% local, ~85.2%
            // measured in CI, because CI legitimately skips the native-dep ambient journeys), so a
            // 0.3% environment swing decided whether the gate was red. That is a gate reporting the
            // runner rather than the code.
            //
            // What 80 actually loosens is branches ALONE — statements, functions and lines all measure
            // 91-93% in pro and higher in core, so they stay far above either line. It is a floor
            // against regression, not a target: the standard in CLAUDE.md is still 85%, every change
            // that adds logic adds tests, and this number only moves back UP.
            statements: 80,
            branches: 80,
            functions: 80,
            lines: 80,
            // pro/** stays separately regression-guarded (mobile pattern), same uniform floor.
            // Only applied when pro is checked out (see hasPro) so a core-only CI run doesn't error.
            ...(hasPro
              ? { 'pro/**': { statements: 80, branches: 80, functions: 80, lines: 80 } }
              : {})
          }
    }
  }
})
