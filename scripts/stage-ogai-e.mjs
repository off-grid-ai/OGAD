// Part of electron-builder's beforePack hook (before-pack.mjs): puts the OGAI-E engines for the platform being built into build/ogai-e, which
// every installer carries as resources/ogai-e (electron-builder.yml). They are the ones OGAI-E itself pins by hash
// (packs.json), fetched and checked by its own code, so the app never names an engine version of its own.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ensurePack, packKey, shippedManifest } from 'ogai-e'
import { packageTarget } from './package-target.mjs'

const build = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build')
/** The one build of each platform that runs on every computer: NVIDIA's own is 2 GB and downloads where it helps. */
const chipFor = (platform, arch) => {
  if (platform !== 'darwin') return 'vulkan'
  // An Intel Mac runs every engine on the processor: our Metal builds are for Apple silicon.
  return arch === 'arm64' ? 'metal' : 'cpu'
}

/** What we ship. An installer for one of these never goes out without engines. No release has an ARM Windows one yet. */
const SHIPPED = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']

/** Copies the engines without the search and voice models packed beside them (550 MB): with them, the Mac update
 *  is past the 1 GiB that macOS can install. Their `version` stays with them, so the app can tell a newer one. */
export function stageEngines(from, to, version) {
  fs.rmSync(to, { recursive: true, force: true })
  fs.cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (file) => path.relative(from, file) !== 'models'
  })
  const config = path.join(to, 'engine.json')
  const engine = JSON.parse(fs.readFileSync(config, 'utf8'))
  fs.writeFileSync(config, `${JSON.stringify({ ...engine, version, models: [] }, null, 2)}\n`)
}

/** What people had before an engine left the app itself. A pack without one of these would take that feature away. */
const NEEDED = [
  'llama',
  'sd',
  'whisper',
  'ort-server',
  'sherpa-onnx',
  'espeak-ng',
  'speaker-diarize'
]

/** LiteRT looks for the DirectX compiler only beside itself: without it, no LiteRT model starts on a graphics card. */
const BESIDE_LITERT = ['dxcompiler.dll', 'dxil.dll']

/** Stops the build when the staged engines lack a program or library the app relies on. */
export function requireEngines(dir) {
  const there = fs.readdirSync(path.join(dir, 'bin'))
  // A processor-only pack names its engine folders llama-cpu, sd-cpu and whisper-cpu.
  const missing = NEEDED.filter((name) => !there.includes(name) && !there.includes(`${name}-cpu`))
  const litert = path.join(dir, 'bin', 'litert-server')
  if (fs.existsSync(path.join(litert, 'litert-server.exe')))
    for (const name of BESIDE_LITERT)
      if (!fs.existsSync(path.join(litert, name))) missing.push(`litert-server/${name}`)
  if (missing.length) throw new Error(`The OGAI-E engine pack lacks ${missing.join(', ')}.`)
}

/** Runs the staged service and chat engine once, so a build with engines that can't start fails here. */
function startOnce(dir) {
  const exe = process.platform === 'win32' ? '.exe' : ''
  // A processor-only pack names its engine folders llama-cpu, sd-cpu and whisper-cpu.
  const chat = ['llama', 'llama-cpu'].find((name) => fs.existsSync(path.join(dir, 'bin', name)))
  if (!chat) throw new Error(`The engines in ${dir} have no chat engine.`)
  for (const program of ['lemond', path.join('bin', chat, 'llama-server')])
    execFileSync(path.join(dir, `${program}${exe}`), ['--version'], {
      stdio: 'pipe',
      timeout: 60_000
    })
}

export default async function stageOgaiE(context, manifest = shippedManifest()) {
  const { platform, arch } = packageTarget(context)
  const to = path.join(build, 'ogai-e')
  const key = packKey(platform, arch, chipFor(platform, arch))
  const asset = manifest.packs[key]
  if (!asset) {
    if (SHIPPED.includes(`${platform}-${arch}`))
      throw new Error(`OGAI-E has no engine pack for ${key}.`)
    // Another platform's engines must not stay behind for this one.
    fs.rmSync(to, { recursive: true, force: true })
    console.warn(`[ogai-e] no engine pack for ${key} yet: this installer has none`)
    return
  }
  const home = process.env.OFFGRID_ENGINE_PACK_CACHE || path.join(build, 'ogai-packs')
  const { engineDir } = await ensurePack(asset, home)
  stageEngines(engineDir, to, asset.version)
  requireEngines(to)
  if (platform === process.platform && arch === process.arch) startOnce(to)
  console.log(`[ogai-e] staged ${asset.id} ${asset.version} for ${key}`)
}
