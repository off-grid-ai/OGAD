// The Snapdragon X NPU for search and re-ranking: ONNX Runtime with Qualcomm's QNN plugin EP.
// A Windows arm64 build carries the plugin beside onnxruntime-node's binding (bin/.../win32/arm64/qnn,
// from .github/workflows/build-onnxruntime-qnn.yml); the patched binding registers it when a session asks
// for 'qnn' with its path. Kept free of transformers.js and ONNX Runtime so the main process can ask.

import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { BackendFacts } from '@offgrid/models'

/** The plugin's file name in its folder. */
export const QNN_PLUGIN_FILE = 'onnxruntime_providers_qnn.dll'

/**
 * The longest input the NPU takes, in tokens: the length its models are compiled at. The NPU needs fixed
 * input shapes, so every text is padded to this length; longer text is cut, as the CPU path cuts at the
 * model's own limit.
 */
export const QNN_SEQUENCE_LENGTH = 256

/** Why the NPU route passed when the model's compiled NPU copy for this chip is not on this computer. */
export const NPU_MODEL_NOT_DOWNLOADED = 'NPU model not downloaded'

/**
 * The Snapdragon family an NPU model is compiled for, from the processor's name, or null on any other
 * chip. A compiled model runs only on the NPU generation it was built for: X Elite and X Plus share one,
 * X2 Elite and X2 Plus the next.
 */
export function qnnSoc(cpu: string = os.cpus()[0]?.model ?? ''): string | null {
  if (/\bX2[EP]\d|\bX2 (Elite|Plus)\b/i.test(cpu)) return 'snapdragon-x2-elite'
  if (/\bX1[EP]\d|\bX (Elite|Plus)\b/i.test(cpu)) return 'snapdragon-x-elite'
  return null
}

/**
 * A model folder's NPU copy compiled for `soc`, when both its files are on disk: onnx/qnn/<soc>/model.onnx
 * (one EPContext node) and the context binary model.bin it names beside it.
 */
export function qnnContextModel(folder: string | null, soc: string | null): string | null {
  if (!folder || !soc) return null
  const dir = path.join(folder, 'onnx', 'qnn', soc)
  const file = path.join(dir, 'model.onnx')
  return fs.existsSync(file) && fs.existsSync(path.join(dir, 'model.bin')) ? file : null
}

/** The package folder of a module: the nearest parent of its entry file holding its package.json. */
function packageFolder(entry: string, name: string): string | null {
  for (let dir = path.dirname(entry); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json')
    if (!fs.existsSync(manifest)) continue
    try {
      if ((JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: string }).name === name)
        return dir
    } catch {
      // An unreadable manifest is not the package's; keep looking up.
    }
  }
  return null
}

/**
 * The folder of the onnxruntime-node binding Transformers.js loads, for `arch` on Windows, outside the asar
 * archive (native files are unpacked). It also holds the Visual C++ runtime DLLs the build ships beside the
 * binding. Found from Transformers.js's entry file, since its exports map does not offer its package.json.
 */
export function onnxBindingDir(
  arch: string = process.arch,
  from: string = __filename
): string | null {
  try {
    const load = createRequire(from)
    const transformers = packageFolder(
      load.resolve('@huggingface/transformers'),
      '@huggingface/transformers'
    )
    if (!transformers) return null
    const ort = path.dirname(
      createRequire(path.join(transformers, 'package.json')).resolve(
        'onnxruntime-node/package.json'
      )
    )
    const dir = path
      .join(ort, 'bin', 'napi-v6', 'win32', arch)
      .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`)
    return fs.existsSync(dir) ? dir : null
  } catch {
    return null
  }
}

/** The QNN plugin of the onnxruntime-node copy Transformers.js loads, when this build has one. */
export function qnnPluginPath(
  platform: string = process.platform,
  arch: string = process.arch,
  from: string = __filename
): string | null {
  if (platform !== 'win32' || arch !== 'arm64') return null
  const dir = onnxBindingDir(arch, from)
  const plugin = dir && path.join(dir, 'qnn', QNN_PLUGIN_FILE)
  return plugin && fs.existsSync(plugin) ? plugin : null
}

/** What the router needs to know: absent off Windows arm64, usable when the plugin is here. */
export function onnxQnnFact(
  platform: string = process.platform,
  arch: string = process.arch,
  plugin: string | null = qnnPluginPath(platform, arch)
): BackendFacts['onnxQnn'] {
  if (platform !== 'win32' || arch !== 'arm64') return undefined
  return plugin ? { usable: true } : { usable: false, reason: { code: 'not-installed' } }
}

/**
 * Session options that keep the work on the NPU's HTP or fail: no quiet move of any node to the CPU (a
 * session that would split fails, and the ladder moves on). Shapes and precision come compiled in.
 */
export function qnnSessionOptions(pluginPath: string): Record<string, unknown> {
  return {
    executionProviders: [{ name: 'qnn', pluginPath, backendType: 'htp' }],
    extra: { session: { disable_cpu_ep_fallback: '1' } },
    enableCpuMemArena: false
  }
}
