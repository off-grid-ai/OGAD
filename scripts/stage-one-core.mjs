#!/usr/bin/env node
// Stage our one-core engines (chat, pictures, video, speech, search and voice behind one API) as one
// updatable engine, ready for scripts/publish-engine.mjs.
//
//   node scripts/stage-one-core.mjs --chip cuda|vulkan --bin <engines> --api <lemond folder> --models <folder> \
//     --config <engine.json> [--cuda-runtime <folder> --cpu <engines>] --version b13705-ogai2 --min-app 0.0.70 --out <dir>
//
// Becomes `<out>/ogai-<chip>/engine/...`, the folder engineFolderDir() finds (src/main/runtime-env.ts).
// `--min-app` is required: an older app would download it and never use it.
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const names = ['chip', 'bin', 'api', 'models', 'config', 'version', 'min-app', 'out']
const { values } = parseArgs({
  options: Object.fromEntries(
    [...names, 'cuda-runtime', 'cpu'].map((name) => [name, { type: 'string' }])
  )
})
const cuda = values.chip === 'cuda'
const missing = [...names, ...(cuda ? ['cuda-runtime', 'cpu'] : [])].filter((name) => !values[name])
if (missing.length) {
  console.error(`stage-one-core.mjs needs --${missing.join(', --')}`)
  process.exit(1)
}

const config = JSON.parse(fs.readFileSync(values.config, 'utf8'))
if (config.backend !== values.chip)
  throw new Error(`${values.config} is for ${config.backend}, not ${values.chip}`)
const id = `ogai-${values.chip}`
const target = path.join(path.resolve(values.out), id)
const engine = path.join(target, 'engine')
fs.rmSync(target, { recursive: true, force: true })
fs.mkdirSync(path.join(engine, 'bin'), { recursive: true })
/** Folders given as links are followed; the library links inside them stay links. */
const copy = (from, to, filter) =>
  fs.cpSync(fs.realpathSync(from), path.join(engine, to), {
    recursive: true,
    verbatimSymlinks: true,
    filter
  })
const folders = cuda
  ? ['core-cuda', 'llama-cuda', 'sd-cuda', 'whisper-cuda']
  : ['llama', 'sd', 'whisper']
for (const folder of folders) copy(path.join(values.bin, folder), `bin/${folder}`)
if (cuda) copy(values['cuda-runtime'], 'bin/cuda-runtime')
// The same engines without a graphics library, where the app looks when a computer has no card or its card
// fails. A CUDA build takes them from the Vulkan one (`--cpu`), which carries a build for every processor.
// The store keeps one copy of a file however many folders use it, so on Vulkan these add nothing to a download.
for (const folder of ['llama', 'sd', 'whisper'])
  copy(
    path.join(cuda ? values.cpu : values.bin, folder),
    `bin/${folder}-cpu`,
    (file) => !/vulkan/i.test(path.basename(file))
  )
for (const entry of fs.readdirSync(values.api)) copy(path.join(values.api, entry), entry)
for (const file of new Set(config.models.flatMap((model) => model.files)))
  copy(path.join(values.models, file), `models/${file}`)
const server = `engine/bin/llama${cuda ? '-cuda' : ''}/llama-server`
// A Windows build carries .exe files; the app checks the program by its real name.
const smokeTest = fs.existsSync(path.join(target, `${server}.exe`)) ? `${server}.exe` : server
fs.writeFileSync(path.join(engine, 'engine.json'), `${JSON.stringify(config, null, 2)}\n`)
fs.writeFileSync(
  path.join(target, 'engine.json'),
  `${JSON.stringify(
    {
      id,
      version: values.version,
      minApp: values['min-app'],
      smokeTest,
      // Each machine gets one of the two.
      ...(cuda ? { requires: 'nvidia' } : { skipOn: 'nvidia' })
    },
    null,
    2
  )}\n`
)
console.log(`Staged ${id} ${values.version} in ${target}`)
