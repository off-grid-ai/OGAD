// A new OGAI-E engine folder answers once, for real, before the app moves to it.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { Ogai, type RanOn } from '@ogai/sdk'
import { readEngineFolder, serve } from 'ogai-e'

/** Has the search model that comes in an engine folder embed a word, in a place of its own so nothing of the person's
 *  is touched. Undefined when the folder carries no such model. */
async function askFolder(engineDir: string): Promise<RanOn | undefined> {
  const model = readEngineFolder(engineDir).models.find(({ kind }) => kind === 'embedding')
  if (!model) return undefined
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-engine-check-'))
  try {
    const apiKey = randomBytes(24).toString('hex')
    const server = await serve({ engineDir, home, port: 0, apiKey, vllm: 'off', log: () => {} })
    try {
      const { vectors, ran_on } = await new Ogai({ baseURL: server.url, apiKey }).run({
        type: 'embed',
        model: model.id,
        input: { input: ['hello'] }
      })
      if (!vectors[0]?.some((value) => value !== 0 && Number.isFinite(value)))
        throw new Error('it gave an empty answer')
      return ran_on
    } finally {
      await server.stop()
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

/** Throws when the engines in `engineDir` can't answer here, or only on the processor where those in `current` use the
 *  graphics card: OGAI-E goes round a graphics engine that does not start, so the answer alone would hide it. */
export async function proveEngine(engineDir: string, current: string | null): Promise<void> {
  const ran = await askFolder(engineDir)
  if (ran?.device !== 'cpu' || !current) return
  const now = await askFolder(current)
  if (now && now.device !== 'cpu')
    throw new Error(`it ran on the processor, where the engine in use runs on ${now.device}`)
}
