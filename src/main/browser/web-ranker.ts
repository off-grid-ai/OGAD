import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, modelsDir } from '../runtime-env'
import { scoreOnOgai } from '../search/search-engine'

/**
 * The web page ranker: a MiniLM-L6 cross-encoder fine-tuned on the action data
 * (scripts/action-data/train/ranker.py), as ONNX. It scores each AX line for the current plan step;
 * @offgrid/use rankedPageView keeps the best lines. The files live in the app's own data folder
 * (local: a synced models folder, such as iCloud Drive, can offload a file the app reads on every
 * action), or else in the models folder:
 *   <data or models>/offgrid-web-ranker/{config.json, tokenizer.json, tokenizer_config.json, onnx/model.onnx}
 * Runs on the processor.
 * Its tokenizer_config.json says how much of a line it was trained to read: 128 tokens.
 */
export const WEB_RANKER_ID = 'offgrid-web-ranker'

/** The ranker's model file: the data folder first, then the models folder. */
function rankerFile(): string | undefined {
  return [dataDir(), modelsDir()]
    .map((root) => join(root, WEB_RANKER_ID, 'onnx', 'model.onnx'))
    .find((file) => existsSync(file))
}

export function webRankerInstalled(): boolean {
  return rankerFile() !== undefined
}

/** The ranker's score for each line (higher is more relevant to the query), same order. */
export async function scoreWebLines(query: string, units: readonly string[]): Promise<number[]> {
  if (!units.length) return []
  const file = rankerFile()
  if (!file) throw new Error('The web page ranker is not on this computer.')
  return (await scoreOnOgai(file, query, units, { chip: 'cpu' })).result
}
