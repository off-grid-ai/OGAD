// OGAI-E, Off Grid AI's own engine, runs OGAI-E model packs: a folder whose manifest.json names its engine.
// A pack's weights use formats only OGAI-E reads (2-bit NVQ2 experts, repacked layouts), so a pack always runs on
// OGAI-E and never falls through to llama-server. The OGAI-E server takes llama-server's own flags and speaks the
// same HTTP API, so it launches, health-checks and proxies exactly like llama-server.
import fs from 'fs'
import path from 'path'

export interface OgaiEFs {
  existsSync(p: string): boolean
  readFileSync(p: string, encoding: 'utf8'): string
}

/** The OGAI-E server's folder under an engine root, and its binary's base name. */
export const OGAI_E_ENGINE_DIR = 'ogai-e'
export const OGAI_E_SERVER = 'nordchat'

/** The pack folder when the model file sits in an OGAI-E pack, else null. */
export function ogaiEPackDir(modelPath: string, fsys: OgaiEFs = fs): string | null {
  if (!modelPath) return null
  const dir = path.dirname(modelPath)
  const manifest = path.join(dir, 'manifest.json')
  if (!fsys.existsSync(manifest)) return null
  try {
    const parsed = JSON.parse(fsys.readFileSync(manifest, 'utf8')) as {
      engine?: unknown
      files?: { trunk?: unknown }
    }
    return typeof parsed.engine === 'string' && typeof parsed.files?.trunk === 'string' ? dir : null
  } catch {
    return null
  }
}

/** The bundled OGAI-E server: the first <root>/ogai-e/nordchat that exists, else null. */
export function ogaiEServerPath(
  roots: readonly string[],
  exe: (name: string) => string,
  fsys: Pick<OgaiEFs, 'existsSync'> = fs
): string | null {
  for (const root of roots) {
    const candidate = path.join(root, OGAI_E_ENGINE_DIR, exe(OGAI_E_SERVER))
    if (fsys.existsSync(candidate)) return candidate
  }
  return null
}
