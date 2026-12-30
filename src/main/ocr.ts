// The words on a screen or a page, read through OGAI-E: the computer's own reader where it has one, else a small model.
import fs from 'node:fs'
import type { OcrBlock, OcrInput, OcrReply, PullSource } from '@ogai/sdk'
import { OgaiModels } from './ogai-models'

export type { OcrBlock }

export interface BoxedOcrResult {
  width: number
  height: number
  blocks: OcrBlock[]
  available: boolean
  degradedReason?: string
}

const readers = new OgaiModels()

/** `model` is a reader's own file, for a language the usual reader does not know. */
export async function readPage(
  input: OcrInput,
  { model, signal }: { model?: string; signal?: AbortSignal } = {}
): Promise<OcrReply> {
  const source: Omit<PullSource, 'checkpoints'> = { recipe: 'onnxruntime', labels: ['ocr'] }
  return readers.use(
    async () => {
      const ai = await readers.client()
      const name = model ? await readers.list(ai, { main: model }, source) : undefined
      const reply = await ai.ocr(input, { model: name, signal })
      // The computer's own reader keeps nothing in memory.
      if (reply.ran_on.runtime === 'onnxruntime') readers.loaded.set(reply.model, 0)
      return reply
    },
    () => 'wait'
  )
}

/** A screenshot's words, each with its box where the computer gives one, else line by line. */
export async function runBoxedOCR(imagePath: string): Promise<BoxedOcrResult> {
  try {
    const image = await fs.promises.readFile(imagePath, 'base64')
    const { pages } = await readPage({ image, detail: 'words' })
    const { width = 0, height = 0, blocks = [] } = pages[0] ?? {}
    return { width, height, blocks, available: true }
  } catch (error) {
    console.error('[OCR] a screenshot could not be read:', error)
    return { width: 0, height: 0, blocks: [], available: false, degradedReason: 'ocr_failed' }
  }
}
