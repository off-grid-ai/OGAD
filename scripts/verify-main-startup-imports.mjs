#!/usr/bin/env node
// The main process must open without loading an optional native runtime. A failed native load at
// startup is an uncaught exception, and Electron then shows an error and never opens the app:
// 0.0.58 crashed at launch on Windows because a static import put transformers.js, and with it
// onnxruntime-node's addon, on the startup path. Those packages load on first use instead.
//
// Follows the static require() graph of the built main entry (out/main/index.js) and fails when it
// reaches one of these packages. Dynamic import() is not followed: it runs on first use. The bundle
// is CommonJS: a static import is a top-level `const x = require("...")` line, while a dynamic one
// is `Promise.resolve().then(() => require("..."))`.
//
// Usage: node scripts/verify-main-startup-imports.mjs [out/main]
import fs from 'node:fs'
import path from 'node:path'
import { transformSync } from 'esbuild'

const DEFERRED = ['onnxruntime-node', '@huggingface/transformers']

const outMain = path.resolve(process.argv[2] ?? 'out/main')
const entry = path.join(outMain, 'index.js')
if (!fs.existsSync(entry)) {
  console.error(`Built main entry not found: ${entry} (run electron-vite build first)`)
  process.exit(2)
}

const seen = new Map([[entry, null]])
const queue = [entry]
const failures = []
let uploadsOff = false
while (queue.length) {
  const file = queue.shift()
  // The build ships without line breaks; printed out again, each top-level statement has its own line.
  const code = transformSync(fs.readFileSync(file, 'utf8'), { logLevel: 'error' }).code
  const staticLines = code
    .split('\n')
    .filter((line) => /^\S/.test(line) && !line.includes('Promise.resolve().then('))
  // `const off = { ORT_DISABLE_TELEMETRY: "1", ... }; Object.assign(process.env, off);`
  const off = /([\w$]+) = \{\s*ORT_DISABLE_TELEMETRY: "1"/.exec(code)?.[1]
  uploadsOff ||=
    off !== undefined &&
    staticLines.some((line) => line.includes(`Object.assign(process.env, ${off})`))
  const specs = staticLines.flatMap((line) =>
    [...line.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map((m) => m[2])
  )
  for (const spec of specs) {
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(file), spec.endsWith('.js') ? spec : `${spec}.js`)
      if (fs.existsSync(target) && !seen.has(target)) {
        seen.set(target, file)
        queue.push(target)
      }
    } else if (DEFERRED.some((name) => spec === name || spec.startsWith(`${name}/`))) {
      const chain = []
      for (let at = file; at; at = seen.get(at)) chain.unshift(path.relative(outMain, at))
      failures.push(`${spec} loads at startup: ${chain.join(' -> ')}`)
    }
  }
}

if (!uploadsOff) {
  console.error(
    "The app no longer switches off its libraries' own reports at startup (src/main/bootstrap/no-telemetry.ts)."
  )
  console.error('Without it ONNX Runtime sends usage data to Microsoft.')
  process.exit(1)
}
for (const failure of failures) console.error(failure)
if (failures.length) {
  console.error('Import these packages with a dynamic import() where they are first used.')
  process.exit(1)
}
console.log(
  `Main startup path (${seen.size} files) loads no optional native runtime, and turns ONNX Runtime's uploads off.`
)
