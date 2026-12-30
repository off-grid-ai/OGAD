// Bundle budgets (npm run perf:size, after `electron-vite build`). Raw bytes, not gzip: Electron
// reads these from disk, so what costs startup is how much V8 has to parse, not transfer size.
// Each limit is the size when it was set plus about 10%; a PR that grows a bundle past it fails CI.
// To raise one on purpose, see perf/README.md.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))

// The renderer's entry chunk and stylesheet carry content hashes, so read them from index.html.
const html = fs.readFileSync(path.join(root, 'out/renderer/index.html'), 'utf8')
const asset = (pattern) => {
  const match = pattern.exec(html)
  if (!match) throw new Error(`out/renderer/index.html has no ${pattern}`)
  return path.join('out/renderer', match[1])
}
const rendererEntry = asset(/<script[^>]+src="\.\/(assets\/[^"]+\.js)"/)
const rendererCss = asset(/<link[^>]+href="\.\/(assets\/[^"]+\.css)"/)

const raw = { gzip: false, brotli: false }
// One chunk per language, named after the catalog file (desktop.json).
const CATALOG = 'out/renderer/assets/desktop-*.js'

export default [
  // 2770 → 2900 and 5300 → 5450 kB, 25 Dec 2026: one API for every engine (/v1/run: picking the engine and chip,
  // starting the engine program, naming what ran). It adds about 90 kB; both limits were nearly used up.
  { name: 'main: entry', path: 'out/main/index.js', limit: '2490 kB', ...raw },
  // 5150 → 5300 kB, 9 Dec 2026: files and terminal (sandbox, file operations, command runner) in main.
  // 5450 → 5460 kB, 29 Dec 2026: an MLX copy that cannot run is kept on llama.cpp with its reason (+4 kB).
  // 5460 → 5480 kB, 29 Dec 2026: in-app guide for the OGAI-E beta (+16 kB guide text).
  // 5480 → 4810 and the entry 2900 → 2490 kB, 30 Dec 2026: main ships without comments and indentation (5490 → 4374).
  { name: 'main: everything', path: 'out/main/**/*.js', limit: '4810 kB', ...raw },
  // 63 kB: the voice offer bridge (59 kB) plus the files and terminal bridge (window.api.workspace, +4 kB).
  { name: 'preload', path: 'out/preload/*.js', limit: '63 kB', ...raw },
  { name: 'renderer: first load (entry JS)', path: rendererEntry, limit: '17460 kB', ...raw },
  { name: 'renderer: first load (CSS)', path: rendererCss, limit: '970 kB', ...raw },
  // Language catalogs load one at a time (app-language.ts, import.meta.glob), so each has its own
  // budget and they stay out of the total: adding a language must not grow what one person loads.
  {
    name: 'renderer: all JS',
    path: ['out/renderer/assets/*.js', `!${CATALOG}`],
    limit: '24000 kB',
    ...raw
  },
  ...fs.globSync(CATALOG, { cwd: root }).map((file) => ({
    name: `renderer: language catalog ${path.basename(file)}`,
    path: file,
    limit: '320 kB',
    ...raw
  }))
]
