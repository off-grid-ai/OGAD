// electron-builder's beforePack hook: puts the OGAI-E engines for the platform being built into build/ogai-e, which
// every installer carries as resources/ogai-e (electron-builder.yml). They are the ones OGAI-E itself pins by hash
// (packs.json), fetched and checked by its own code, so the app never names an engine version of its own.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensurePack, packKey, shippedManifest } from 'ogai-e'
import { targetOnnxRuntime } from './prune-onnx-runtime.mjs'

const build = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build')
/** The one build of each platform that runs on every computer: NVIDIA's own is 2 GB and downloads where it helps. */
const chipFor = (platform) => (platform === 'darwin' ? 'metal' : 'vulkan')

/** Copies the engines without the search and voice models packed beside them (550 MB): with them, the Mac update
 *  is past the 1 GiB that macOS can install. */
export function stageEngines(from, to) {
  fs.rmSync(to, { recursive: true, force: true })
  fs.cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (file) => path.relative(from, file) !== 'models'
  })
  const config = path.join(to, 'engine.json')
  const engine = JSON.parse(fs.readFileSync(config, 'utf8'))
  fs.writeFileSync(config, `${JSON.stringify({ ...engine, models: [] }, null, 2)}\n`)
}

export default async function stageOgaiE(context, manifest = shippedManifest()) {
  const { platform, arch } = targetOnnxRuntime(context)
  const to = path.join(build, 'ogai-e')
  const key = packKey(platform, arch, chipFor(platform))
  const asset = manifest.packs[key]
  if (!asset) {
    // Another platform's engines must not stay behind for this one.
    fs.rmSync(to, { recursive: true, force: true })
    console.warn(`[ogai-e] no engine pack for ${key} yet: this installer has none`)
    return
  }
  const home = process.env.OFFGRID_ENGINE_PACK_CACHE || path.join(build, 'ogai-packs')
  const { engineDir } = await ensurePack(asset, home)
  stageEngines(engineDir, to)
  console.log(`[ogai-e] staged ${asset.id} ${asset.version} for ${key}`)
}
