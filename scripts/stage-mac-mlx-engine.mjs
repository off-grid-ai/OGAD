#!/usr/bin/env node
// Stage a Mac's MLX engine folder: lemond (our Lemonade fork's embeddable build), serving MLX models only,
// ready for scripts/publish-engine.mjs.
//
//   node scripts/stage-mac-mlx-engine.mjs --api <unpacked lemonade-embeddable folder> --version <lemonade ref> \
//     --min-app 0.0.67 --out <dir>
//
// Becomes `<out>/ogai-metal/engine/...`, the folder engineFolderDir() finds (src/main/runtime-env.ts). Its
// engine.json names the engines it serves and its chip apart ({"serves": ["mlx"], "chip": "metal"}) and no
// `backend`, so an app from before reads no folder there instead of sending every model to it. The app's own
// llama.cpp, image and speech engines keep every other model. The store marks it on demand: it downloads
// when a person adds MLX.
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const names = ['api', 'version', 'min-app', 'out']
const { values } = parseArgs({
  options: Object.fromEntries(names.map((name) => [name, { type: 'string' }]))
})
const missing = names.filter((name) => !values[name])
if (missing.length) {
  console.error(`stage-mac-mlx-engine.mjs needs --${missing.join(', --')}`)
  process.exit(1)
}
const api = fs.realpathSync(values.api)
if (!fs.existsSync(path.join(api, 'lemond'))) throw new Error(`${api} has no lemond`)

const id = 'ogai-metal'
const target = path.join(path.resolve(values.out), id)
const engine = path.join(target, 'engine')
fs.rmSync(target, { recursive: true, force: true })
fs.mkdirSync(engine, { recursive: true })
// lemond with its resources; the library links inside stay links.
for (const entry of fs.readdirSync(api))
  fs.cpSync(path.join(api, entry), path.join(engine, entry), {
    recursive: true,
    verbatimSymlinks: true
  })
fs.writeFileSync(
  path.join(engine, 'engine.json'),
  `${JSON.stringify({ serves: ['mlx'], chip: 'metal', models: [] }, null, 2)}\n`
)
fs.writeFileSync(
  path.join(target, 'engine.json'),
  `${JSON.stringify(
    {
      id,
      version: values.version,
      minApp: values['min-app'],
      smokeTest: 'engine/lemond',
      onDemand: true
    },
    null,
    2
  )}\n`
)
console.log(`Staged ${id} ${values.version} in ${target}`)
