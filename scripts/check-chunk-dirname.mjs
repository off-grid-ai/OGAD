#!/usr/bin/env node
// A code-split chunk runs from out/<target>/chunks/, so __dirname there is the chunk folder, not the folder
// its source file sat beside. A path built from __dirname in a chunk that names a file which is not there
// fails only at run time, and only on the path that loads it (the Windows ONNX CUDA check forked a
// missing embeddings-worker.js for months; a window preload broke the same way before). This checks the
// built output: every __dirname path made of fixed strings, in every chunk, must exist.
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(process.argv[2] ?? 'out')
const CALL = /\b(?:join|resolve)\(\s*__dirname\s*((?:,\s*(?:"[^"]*"|'[^']*'|`[^`$]*`)\s*)+)\)/g
const PART = /"([^"]*)"|'([^']*)'|`([^`$]*)`/g

const missing = []
let checked = 0
for (const target of ['main', 'preload']) {
  const chunks = path.join(root, target, 'chunks')
  if (!fs.existsSync(chunks)) continue
  for (const name of fs.readdirSync(chunks)) {
    if (!/\.(c|m)?js$/.test(name)) continue
    const code = fs.readFileSync(path.join(chunks, name), 'utf8')
    for (const call of code.matchAll(CALL)) {
      const parts = [...call[1].matchAll(PART)].map((m) => m[1] ?? m[2] ?? m[3])
      const resolved = path.join(chunks, ...parts)
      checked++
      if (!fs.existsSync(resolved))
        missing.push(`${target}/chunks/${name}: __dirname + ${parts.join('/')} -> ${path.relative(root, resolved)} (missing)`)
    }
  }
}

if (missing.length) {
  console.error(
    `A code-split chunk resolves a file from its own folder that is not there (${missing.length}):\n  ` +
      missing.join('\n  ') +
      '\nResolve it from a module in the entry bundle (as embeddings.ts builtWorkerEntry does) or from app.getAppPath().'
  )
  process.exit(1)
}
console.log(`chunk __dirname paths: ${checked} checked, all present`)
