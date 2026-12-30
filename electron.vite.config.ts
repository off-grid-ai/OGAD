import { resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createRendererContentSecurityPolicy } from './src/shared/renderer-csp'
import { collectUiActionIds } from './scripts/config/ui-action-ids'
import {
  checkOauthBuildConfig,
  readUserBuildEnv,
  resolveOauthBuildConfig
} from './scripts/oauth-build-config.mjs'

// Dev-only: link @offgrid/operator-ui to a local checkout of off-grid-ai/ui-library, so library
// edits hot-reload here without a PR, pin and bump. Unset (CI, releases) changes nothing.
//   OPERATOR_UI_SRC=../ui-library npm run dev   (or npm run dev:linked)
const operatorUiRoot = process.env.OPERATOR_UI_SRC ? resolve(process.env.OPERATOR_UI_SRC) : null
if (operatorUiRoot) console.log(`[operator-ui] linked to ${operatorUiRoot}`)

/** Each package export, pointed at the source file behind its dist output. */
function operatorUiAliases(): { find: RegExp; replacement: string }[] {
  if (!operatorUiRoot) return []
  const pkg = JSON.parse(readFileSync(resolve(operatorUiRoot, 'package.json'), 'utf8')) as {
    exports: Record<string, string | { import?: string }>
  }
  const aliases: { find: RegExp; replacement: string }[] = []
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const built = typeof target === 'string' ? target : target.import
    if (!built?.startsWith('./dist/')) continue
    const rel = built.slice('./dist/'.length)
    let source: string | undefined
    if (rel.endsWith('.js')) {
      const base = resolve(operatorUiRoot, 'src', rel.slice(0, -'.js'.length))
      source = ['.tsx', '.ts'].map((ext) => base + ext).find((file) => existsSync(file))
    } else if (rel.endsWith('.css') && rel !== 'styles.css' && rel !== 'desktop.css') {
      // Plain CSS in src (alive, skins, lightbox, pdf). styles.css and desktop.css are Tailwind
      // entry points, so their dist builds stay.
      const candidate = resolve(operatorUiRoot, 'src', rel)
      source = existsSync(candidate) ? candidate : undefined
    }
    if (!source) continue // e.g. pdf.worker.min.mjs stays on the installed package
    const name = `@offgrid/operator-ui${subpath.slice(1)}`
    aliases.push({
      find: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`),
      replacement: source
    })
  }
  return aliases
}

// Tailwind scans the installed dist (main.css @source); when linked, scan the library's src too,
// so classes used only in a new library change are generated.
const operatorUiTailwindSource = {
  name: 'offgrid-operator-ui-link-source',
  enforce: 'pre' as const,
  transform(code: string, id: string): string | null {
    if (!operatorUiRoot || !id.replace(/\?.*$/, '').endsWith('/src/renderer/src/assets/main.css'))
      return null
    return code.replace(
      '@source "../../../../node_modules/@offgrid/operator-ui/dist";',
      `@source "../../../../node_modules/@offgrid/operator-ui/dist";\n@source "${resolve(operatorUiRoot, 'src')}";`
    )
  }
}

// Open-core seam: the private `pro/` git submodule is present only in paid
// builds. When it's missing (free / contributor build) we alias the pro entry
// points to a null stub so the app builds and runs with core features only.
// Mirrors mobile/metro.config.js (proExists + extraNodeModules).
// OFFGRID_FORCE_CORE=1 builds the free/core artifact even when the pro/ submodule
// is checked out — lets CI (and local) produce BOTH core and pro DMGs from one
// checkout without removing the submodule.
const forceCore = process.env.OFFGRID_FORCE_CORE === '1'
const proExists = !forceCore && existsSync(resolve('pro/package.json'))
const stub = resolve('src/bootstrap/proStub.ts')
const proMain = proExists ? resolve('pro/main/index.ts') : stub
const proRenderer = proExists ? resolve('pro/renderer/index.tsx') : stub

// Baked into every bundle so runtime code can tell a pro build from a free build
// without relying on an env var default (which can't distinguish "unset" from "pro").
const proDefine = { __OFFGRID_PRO__: JSON.stringify(proExists) }
// The app's own version. An unpackaged launch that points Electron at a script rather than this
// package (the e2e capture fixtures) gets Electron's version from app.getVersion().
const appVersion = (
  JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }
).version
// App registrations for Connect with Off Grid AI (scripts/oauth-build-config.mjs). Only a Desktop
// Google registration is accepted: a Web application's confidential secret must not enter an
// installed app. A release build (OFFGRID_REQUIRE_OAUTH=1) fails rather than ship without them.
const oauth = resolveOauthBuildConfig([
  process.env,
  loadEnv('production', process.cwd(), ['GOOGLE_', 'MICROSOFT_']),
  readUserBuildEnv()
])
checkOauthBuildConfig(oauth, { pro: proExists, require: process.env.OFFGRID_REQUIRE_OAUTH === '1' })
const microsoftClientId = oauth.microsoftClientId
const googleClientId = oauth.google.clientId
const googleClientSecret = oauth.google.clientSecret

// Sourcemaps, for one purpose: making the e2e run's coverage land on source.
//
// Playwright launches the BUILT app, so V8 records execution against out/main/index.ts's bundle - a
// single 17k-statement file that says nothing about which of src/main/*.ts and pro/main/*.ts ran.
// Without a map, e2e coverage cannot be joined to a diff, and 25 specs that drive the real app
// (devices-sync.spec.ts stands up a synthetic peer with a real SyncEngine) go on counting for nothing.
//
// Gated on the same variable that turns the capture on, so a normal build - and every shipped
// artifact - is byte-identical to what it was: no maps emitted, nothing referenced, no size cost.
const coverageSourcemap = process.env.OFFGRID_E2E_COVERAGE ? ('inline' as const) : false
// The `ui_action` allow-list (docs/ANALYTICS.md): fixed ids from the renderer source this build
// ships, so main can drop any id that is not one of them.
const uiActionIds = collectUiActionIds([
  resolve('src/renderer/src'),
  ...(proExists ? [resolve('pro/renderer')] : []),
  resolve('node_modules/@offgrid/operator-ui/dist')
])
const rendererStyleNonce = randomBytes(18).toString('base64url')
const rendererContentSecurityPolicy = createRendererContentSecurityPolicy(rendererStyleNonce)

export default defineConfig({
  main: {
    define: {
      ...proDefine,
      __OFFGRID_APP_VERSION__: JSON.stringify(appVersion),
      __OFFGRID_UI_ACTION_IDS__: JSON.stringify(uiActionIds),
      __OFFGRID_MICROSOFT_CLIENT_ID__: JSON.stringify(microsoftClientId),
      __OFFGRID_GOOGLE_CLIENT_ID__: JSON.stringify(googleClientId),
      __OFFGRID_GOOGLE_CLIENT_SECRET__: JSON.stringify(googleClientSecret)
    },
    // Shipped main code carries no comments or indentation (about a fifth of its size, all of which V8
    // reads at startup). Names and code stay as written, so stacks and functions sent to a page still read.
    esbuild: { minifyWhitespace: true, minifyIdentifiers: false, minifySyntax: false },
    build: {
      minify: coverageSourcemap ? false : 'esbuild',
      sourcemap: coverageSourcemap,
      // The embedding worker is a SECOND main-process entry, bundled beside index.js so
      // embeddings.ts can spawn it by path. It must not be folded into the main chunk: the point
      // is that native ONNX inference runs off the thread that owns the window.
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'embeddings-worker': resolve('src/main/embeddings-worker.ts'),
          'documents-extract-worker': resolve('src/main/documents/extract-worker.ts'),
          'documents-ocr-worker': resolve('src/main/documents/ocr-worker.ts'),
          'tts-onnx-worker': resolve('src/main/tts-onnx-worker.ts'),
          // Pro's Scribe grammar model runs in its own utility process, like tts-onnx-worker.
          ...(proExists
            ? { 'scribe-grammar-worker': resolve('pro/main/writing/grammar-worker.ts') }
            : {})
        }
      }
    },
    // Deps are externalized by default (resolved from node_modules at runtime).
    // @scure/bip39 + @noble/hashes are ESM-only ("type":"module"); a CJS main
    // process require()-ing them throws ERR_REQUIRE_ESM at runtime. Exclude them
    // from externalization so Rollup BUNDLES them into the main chunk (transpiled
    // to the output format), sidestepping the ESM/CJS boundary. Used by the pro
    // vault recovery-phrase feature (pro/main/vault/vault-recovery.ts).
    plugins: [
      externalizeDepsPlugin({
        exclude: [
          '@scure/bip39',
          '@noble/hashes',
          '@offgrid/executorch-speech',
          'electron-context-menu'
        ]
      })
    ],
    resolve: {
      alias: {
        '@offgrid/core': resolve('src'),
        '@offgrid/pro/main': proMain
      }
    }
  },
  preload: {
    define: proDefine,
    build: {
      sourcemap: coverageSourcemap,
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          ...(proExists
            ? { 'meeting-recorder': resolve('pro/main/meeting-recorder-preload.ts') }
            : {})
        }
      }
    }
  },
  renderer: {
    define: proDefine,
    build: { sourcemap: coverageSourcemap },
    // Renderer Web Workers (`new Worker(new URL('./x.ts', import.meta.url), { type: 'module' })`)
    // bundle as ES modules, so a worker may code-split (Pro's Scribe checker loads its dictionary
    // lazily). The default IIFE format refuses a worker with dynamic imports.
    worker: { format: 'es' },
    html: { cspNonce: rendererStyleNonce },
    resolve: {
      alias: [
        { find: '@renderer', replacement: resolve('src/renderer/src') },
        { find: '@', replacement: resolve('src/renderer/src') },
        { find: '@offgrid/core', replacement: resolve('src') },
        { find: '@offgrid/pro/renderer', replacement: proRenderer },
        ...operatorUiAliases()
      ],
      // One copy each of the editor cores in every build: CodeMirror rejects extensions made by a
      // second @codemirror/state ("Unrecognized extension value"), and the library carries its own
      // copies (nested @codemirror/view when pinned, a whole set when linked).
      // Linked library source also imports these from its own node_modules: two Reacts break hooks;
      // two motions break shared animation context; two Base UIs drop the CSP nonce that main.tsx's
      // CSPProvider gives the library's selects and menus.
      dedupe: [
        '@codemirror/state',
        '@codemirror/view',
        '@codemirror/language',
        '@codemirror/commands',
        '@codemirror/search',
        '@codemirror/autocomplete',
        '@codemirror/lint',
        '@lezer/common',
        '@lezer/highlight',
        '@lezer/lr',
        // The i18n JSX runtime lives in the shared repo, which has no React: its `react/jsx-runtime`
        // must be this app's React.
        'react',
        ...(operatorUiRoot
          ? [
              'react',
              'react-dom',
              'motion',
              'radix-ui',
              '@base-ui/react',
              '@phosphor-icons/react',
              'react-resizable-panels'
            ]
          : [])
      ]
    },
    server: operatorUiRoot ? { fs: { allow: [resolve('.'), operatorUiRoot] } } : undefined,
    plugins: [
      operatorUiTailwindSource,
      {
        name: 'offgrid-renderer-csp',
        transformIndexHtml: {
          order: 'pre',
          handler: () => [
            {
              tag: 'meta',
              attrs: {
                'http-equiv': 'Content-Security-Policy',
                content: rendererContentSecurityPolicy
              },
              injectTo: 'head-prepend'
            }
          ]
        }
      },
      // JSX compiles against @offgrid/i18n's runtime: React's own, with text children and readable props
      // shown in the app language. In English it hands React the same props, so nothing changes.
      react({ jsxImportSource: '@offgrid/i18n' }),
      tailwindcss()
    ]
  }
})
