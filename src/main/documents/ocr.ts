// PageOcrPort: reads scanned PDF pages through OGAI-E.
//
// - A Mac's own reader takes the PDF itself, and reads Latin and CJK text at about 0.2–0.5 s a page.
// - Elsewhere, and for a document in an Indian script, which a Mac's reader does not know, each page's scan goes to a
//   small model. The one that comes with the engines reads English and Chinese; the official PaddlePaddle Devanagari
//   PP-OCRv5 recognizer (Apache-2.0) downloads on first use for Hindi, Marathi and Nepali.

import fs, { existsSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { DocumentPage, PageOcrPort } from '@offgrid/rag/documents'
import { OgaiError } from '@ogai/sdk'
import { modelsDir } from '../runtime-env'
import { withStorageDownload } from '../model-storage-guard'
import { readPage } from '../ocr'
import { documentStore } from './sqlite-store'
import { scansOf, type Scan } from './scans'

const DEVANAGARI_REPO =
  'https://huggingface.co/PaddlePaddle/devanagari_PP-OCRv5_mobile_rec_onnx/resolve/main'
const DEVANAGARI = /[ऀ-ॿ]/g

/** Does the readable part of this document use an Indian script? */
async function usesIndicScript(documentId: string): Promise<boolean> {
  const pages = await documentStore.readPages(documentId)
  let indic = 0
  let letters = 0
  for (const page of pages) {
    if (page.needsOcr) continue
    indic += page.text.match(DEVANAGARI)?.length ?? 0
    letters += page.text.replace(/\s+/g, '').length
    if (letters > 20_000) break
  }
  return letters > 0 && indic / letters > 0.2
}

/** The character list from PaddleOCR's inference.yml (`PostProcess.character_dict`). */
function characterDictionary(yml: string): string[] {
  const lines = yml.split('\n')
  const start = lines.findIndex((line) => /^\s*character_dict:\s*$/.test(line))
  if (start < 0) return []
  const indent = lines[start]!.search(/\S/)
  const chars: string[] = []
  for (const line of lines.slice(start + 1)) {
    const match = /^(\s*)-\s?(.*)$/.exec(line)
    if (!match || match[1]!.length < indent) break
    let value = match[2]!
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1).replace(/''/g, "'")
    }
    chars.push(value)
  }
  return chars
}

let devanagariModel: Promise<string> | null = null

/** The Devanagari reader's file, downloaded once into the models folder with its characters beside it. */
function ensureDevanagariModel(): Promise<string> {
  devanagariModel ??= withStorageDownload(async () => {
    const dir = path.join(modelsDir(), 'ocr', 'devanagari_PP-OCRv5_mobile_rec')
    const model = path.join(dir, 'inference.onnx')
    const dictionaryPath = path.join(dir, 'dict.txt')
    if (!existsSync(model) || !existsSync(dictionaryPath)) {
      await fs.promises.mkdir(dir, { recursive: true })
      const yml = await (await fetch(`${DEVANAGARI_REPO}/inference.yml`)).text()
      const chars = characterDictionary(yml)
      if (chars.length < 50) throw new Error('The Devanagari OCR dictionary could not be read.')
      const response = await fetch(`${DEVANAGARI_REPO}/inference.onnx`)
      if (!response.ok)
        throw new Error(`Downloading the Devanagari OCR model failed (${response.status}).`)
      const temp = `${model}.part`
      await fs.promises.writeFile(temp, Buffer.from(await response.arrayBuffer()))
      await fs.promises.rename(temp, model)
      // No trailing newline: the recognizer maps line N to class N + 1.
      await fs.promises.writeFile(dictionaryPath, chars.join('\n'))
    }
    return model
  })
  devanagariModel.catch(() => {
    devanagariModel = null
  })
  return devanagariModel
}

const running = new Set<Worker>()

/** Each page's scan, taken off the PDF in a worker. In a test there is no built worker, and it is done here. */
async function scans(pdfPath: string, pages: number[], signal?: AbortSignal): Promise<Scan[]> {
  const built = path.join(__dirname, 'documents-scans-worker.js')
  if (!existsSync(built)) return scansOf(pdfPath, pages)
  const worker = new Worker(built, {
    workerData: { pdfPath, pages },
    resourceLimits: { maxOldGenerationSizeMb: 3072 }
  })
  running.add(worker)
  const stop = (): void => void worker.terminate()
  signal?.addEventListener('abort', stop, { once: true })
  try {
    return await new Promise<Scan[]>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('Reading the scans stopped.')))
    })
  } finally {
    signal?.removeEventListener('abort', stop)
    running.delete(worker)
    void worker.terminate()
  }
}

/** False once OGAI-E says this computer has no reader that takes a PDF. */
let pdfReader = true
/** What OGAI-E answers when it takes no PDF here, or not one this big. */
const NOT_HERE = 501
const TOO_BIG = 413

async function readPdf(
  file: string,
  pages: number[],
  signal?: AbortSignal
): Promise<DocumentPage[] | null> {
  if (!pdfReader) return null
  try {
    const pdf = await fs.promises.readFile(file, 'base64')
    const read = await readPage({ pdf, pages }, { signal })
    return read.pages.map(({ page, text }) => ({ page, text }))
  } catch (error) {
    if (!(error instanceof OgaiError) || (error.status !== NOT_HERE && error.status !== TOO_BIG))
      throw error
    if (error.status === NOT_HERE) pdfReader = false
    return null
  }
}

async function readScans(
  file: string,
  pages: number[],
  model: string | undefined,
  signal?: AbortSignal
): Promise<DocumentPage[]> {
  const read: DocumentPage[] = []
  let failure: unknown
  for (const { page, picture } of await scans(file, pages, signal)) {
    if (signal?.aborted) break
    let text = ''
    if (picture) {
      const image = Buffer.from(picture).toString('base64')
      try {
        text = (await readPage({ image }, { model, signal })).text
      } catch (error) {
        // A page that fails stays unread; the rest continue.
        failure = error
        continue
      }
    }
    read.push({ page, text })
  }
  if (failure && !read.length) throw failure
  return read
}

export const pageOcr: PageOcrPort = {
  async recognize(source, pages, { signal, onPage }) {
    if (source.kind !== 'pdf' || !source.path || !pages.length) return []
    const indic = await usesIndicScript(source.id)
    const whole = indic ? null : await readPdf(source.path, pages, signal)
    const read =
      whole ??
      (await readScans(
        source.path,
        pages,
        indic ? await ensureDevanagariModel() : undefined,
        signal
      ))
    for (const page of read) onPage?.(page)
    return read
  }
}

export async function shutdownOcr(): Promise<void> {
  await Promise.all([...running].map((worker) => worker.terminate()))
}
