// Where a search model's files are, and fetching them from Hugging Face on first use.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { resolveTransformersPackage } from '../model-paths'
import { modelsDir, requireModelStorage } from '../runtime-env'

/** Where a downloaded search model's file is kept. */
export function searchModelPath(id: string, file: string): string {
  return path.join(modelsDir(), '.cache', id, file)
}

export interface HubFile {
  name: string
  /** The size it must have, when the catalog knows it. */
  sizeBytes?: number
}

/** Fetches one file of a model, whole or not at all. Returns its size. */
export async function fetchHubFile(
  id: string,
  file: HubFile,
  onBytes?: (received: number) => void,
  signal?: AbortSignal
): Promise<number> {
  const target = searchModelPath(id, file.name)
  const temp = `${target}.part-${randomUUID()}`
  await fs.promises.mkdir(path.dirname(target), { recursive: true })
  try {
    const url = `https://huggingface.co/${id}/resolve/main/${file.name}`
    const response = await fetch(url, { signal })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} for ${file.name}`)
    // A compressed reply gives the size it travels at, not the file's.
    const length = response.headers.get('content-encoding')
      ? 0
      : Number(response.headers.get('content-length'))
    if (length > 0 && file.sizeBytes !== undefined && length !== file.sizeBytes)
      throw new Error('Model file size changed. Refresh the catalog.')
    let received = 0
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        onBytes?.(received)
        callback(null, chunk)
      }
    })
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      counter,
      fs.createWriteStream(temp),
      { signal }
    )
    const whole = file.sizeBytes ?? (length || received)
    if (!received || received !== whole) throw new Error('Model download was incomplete.')
    await fs.promises.rm(target, { force: true })
    await fs.promises.rename(temp, target)
    return received
  } finally {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined)
  }
}

/** The weights a big model keeps beside its graph, as its config names them for this graph. */
function weightFiles(id: string, weight: string): string[] {
  const config = JSON.parse(fs.readFileSync(searchModelPath(id, 'config.json'), 'utf8')) as {
    'transformers.js_config'?: { use_external_data_format?: unknown }
  }
  const said = config['transformers.js_config']?.use_external_data_format
  const byName = said && typeof said === 'object' ? (said as Record<string, unknown>) : null
  const parts = byName ? (byName[weight] ?? byName[path.basename(weight, '.onnx')]) : said
  return Array.from(
    { length: Number(parts) || 0 },
    (_, index) => `onnx/${weight}_data${index ? `_${index}` : ''}`
  )
}

/**
 * The model's graph on this computer. `weights` are the builds that will do, best first; when none is here the first
 * one is downloaded. OFFGRID_EMBEDDINGS_OFFLINE=1 (tests about something else) uses only what is on disk.
 */
export async function searchModelFile(
  id: string,
  weights: readonly string[],
  signal?: AbortSignal
): Promise<string> {
  for (const weight of weights) {
    const folder = resolveTransformersPackage(id, weight)
    if (folder) return path.join(folder, 'onnx', weight)
  }
  if (process.env.OFFGRID_EMBEDDINGS_OFFLINE === '1')
    throw new Error(`${id} is not on this computer.`)
  requireModelStorage()
  const weight = weights[0]!
  const here = (name: string): boolean => fs.existsSync(searchModelPath(id, name))
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json'])
    if (!here(name)) await fetchHubFile(id, { name }, undefined, signal)
  // The graph comes last: with it in place the model counts as here.
  for (const name of [...weightFiles(id, weight), `onnx/${weight}`])
    if (!here(name)) await fetchHubFile(id, { name }, undefined, signal)
  return searchModelPath(id, `onnx/${weight}`)
}
