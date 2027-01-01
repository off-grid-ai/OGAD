/**
 * Scanned pages and screenshots are read by OGAI-E. The app's document engine, its database, the SDK and OGAI-E's server
 * are real; the reader program, Hugging Face and Electron are not.
 */
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { installFakeLlamaEngine } from './harness/fake-llama-engine'
import { installFakeSearchEngine, type FakeSearchEngine } from './harness/fake-search-engine'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-pages-'))
const MODELS = path.join(PROFILE, 'models')
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let engine: FakeSearchEngine
let documents: typeof import('../documents')
/** What was asked of Hugging Face. */
const asked: string[] = []
/** A reader's characters, a line each, as PaddleOCR lists them. */
const LETTERS = Array.from({ length: 60 }, (_, i) => String.fromCodePoint(0x905 + i))

beforeAll(async () => {
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
  vi.stubEnv('OFFGRID_RESOURCE_DIR', undefined)
  installFakeLlamaEngine(path.join(PROFILE, 'bin'))
  engine = installFakeSearchEngine(path.join(PROFILE, 'bin'))
  // The reader that comes with the engines, as an installer carries it.
  const ocr = path.join(PROFILE, 'bin', 'ort-server', 'ocr')
  fs.mkdirSync(ocr)
  for (const name of ['det.onnx', 'rec.onnx', 'dict.txt'])
    fs.writeFileSync(path.join(ocr, name), 'model')
  const { configureRuntime } = await import('../runtime-env')
  configureRuntime({ dataDir: PROFILE, modelsDir: MODELS })
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname !== 'huggingface.co') return real(input, init)
    asked.push(url.pathname)
    if (url.pathname.endsWith('/inference.onnx')) return new Response('weights')
    if (!url.pathname.endsWith('/inference.yml')) return new Response('no', { status: 404 })
    return new Response(
      `PostProcess:\n  character_dict:\n${LETTERS.map((letter) => `  - ${letter}`).join('\n')}\n`
    )
  })
  documents = await import('../documents')
})

afterAll(async () => {
  await documents.shutdownDocuments()
  await (await import('../embeddings')).embeddings.shutdown()
  await (await import('../ogai')).stopOgai()
  ;(await import('../database')).getDB().close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

const picture = (): ReturnType<typeof sharp> =>
  sharp({ create: { width: 600, height: 800, channels: 3, background: '#ffffff' } })

/** A PDF whose last page is a scan. A page of Hindi, with real text, comes before it when asked for. */
async function scannedPdf(name: string, hindi = false): Promise<string> {
  const jpeg = await picture().jpeg().toBuffer()
  const stream = (dict: string, data: Buffer): Buffer =>
    Buffer.concat([
      Buffer.from(`<<${dict}/Length ${data.length}>>\nstream\n`),
      data,
      Buffer.from('\nendstream')
    ])
  const draw = 'q 612 0 0 792 0 0 cm /Scan Do Q'
  const text = `BT /F1 12 Tf 72 720 Td (${'abcde fghij '.repeat(12)}) Tj ET`
  // The letters a to j are shown as Devanagari ones.
  const unicode =
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange <00> <FF> endcodespacerange\n' +
    '1 beginbfrange <61> <6A> <0915> endbfrange\nendcmap end end'
  const page = (contents: number): string =>
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${contents} 0 R/Resources<</Font<</F1 7 0 R>>/XObject<</Scan 6 0 R>>>>>>`
  const objects: (string | Buffer)[] = [
    '<</Type/Catalog/Pages 2 0 R>>',
    hindi ? '<</Type/Pages/Kids[4 0 R 3 0 R]/Count 2>>' : '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    page(5),
    page(8),
    stream('', Buffer.from(draw)),
    stream(
      '/Type/XObject/Subtype/Image/Width 600/Height 800/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode',
      jpeg
    ),
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 9 0 R>>',
    stream('', Buffer.from(text)),
    stream('', Buffer.from(unicode))
  ]
  let body = Buffer.from('%PDF-1.4\n')
  const offsets: number[] = []
  objects.forEach((object, i) => {
    offsets.push(body.length)
    body = Buffer.concat([
      body,
      Buffer.from(`${i + 1} 0 obj\n`),
      Buffer.from(object),
      Buffer.from('\nendobj\n')
    ])
  })
  const rows = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  const end = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${body.length}\n%%EOF`
  const file = path.join(PROFILE, name)
  fs.writeFileSync(file, Buffer.concat([body, Buffer.from(end)]))
  return file
}

async function readDocument(id: string, file: string): Promise<void> {
  documents.startDocumentIngest({ id, name: path.basename(file), kind: 'pdf', path: file })
}

const found = (id: string, query: string): Promise<{ text: string }[]> =>
  documents.documentTurns.searchPassages({ documentIds: [id] }, query)

const reads = (): ReturnType<FakeSearchEngine['requests']> =>
  engine.requests().filter(({ route }) => route === '/read')

it('finds a scanned page by the words on it', async () => {
  engine.page('Harbourfront lease\nRenews in March')
  await readDocument('scan', await scannedPdf('Lease.pdf'))
  await vi.waitFor(
    async () =>
      expect((await found('scan', 'harbourfront lease'))[0]?.text).toContain('Renews in March'),
    { timeout: 20_000, interval: 100 }
  )
  expect(path.basename(reads().at(-1)!.model)).toBe('rec.onnx')
  expect(asked).toEqual([])
})

it('reads the scans of a Hindi document with the Devanagari reader, downloaded once', async () => {
  engine.page('किराया मार्च में')
  await readDocument('hindi', await scannedPdf('Hindi.pdf', true))
  await vi.waitFor(
    async () => expect((await found('hindi', 'किराया'))[0]?.text).toContain('मार्च'),
    {
      timeout: 20_000,
      interval: 100
    }
  )
  const folder = path.join(MODELS, 'ocr', 'devanagari_PP-OCRv5_mobile_rec')
  expect(reads().at(-1)!.model).toBe(path.join(folder, 'inference.onnx'))
  expect(fs.readFileSync(path.join(folder, 'dict.txt'), 'utf8').split('\n')).toHaveLength(60)
  const downloads = asked.length
  await readDocument('hindi-2', await scannedPdf('Hindi again.pdf', true))
  await vi.waitFor(
    async () => expect((await found('hindi-2', 'किराया'))[0]?.text).toContain('मार्च'),
    { timeout: 20_000, interval: 100 }
  )
  expect(asked).toHaveLength(downloads)
})

it('reads a page sent to /v1/run', async () => {
  const { startModelServer, stopModelServer } = await import('../model-server')
  const probe = http.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await promisify(probe.close.bind(probe))()
  await startModelServer(port)
  try {
    engine.page('Total due 42')
    const image = (await picture().png().toBuffer()).toString('base64')
    const send = (input: object): Promise<Response> =>
      fetch(`http://127.0.0.1:${port}/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'ocr', input })
      })
    const reply = await send({ image })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject({
      text: 'Total due 42',
      ran_on: { runtime: 'onnxruntime' }
    })
    expect((await send({})).status).toBe(400)
  } finally {
    stopModelServer()
  }
})

it('gives the words on a screenshot with where they stand, and says so when it can not', async () => {
  const { runBoxedOCR } = await import('../ocr')
  const shot = path.join(PROFILE, 'screen.png')
  await picture().png().toFile(shot)
  engine.page('Save\nCancel')
  const screen = await runBoxedOCR(shot)
  expect(screen).toMatchObject({ width: 800, height: 600, available: true })
  expect(screen.blocks).toEqual([
    { text: 'Save', confidence: 0.9, bounds: { x: 10, y: 20, width: 40, height: 30 } },
    { text: 'Cancel', confidence: 0.9, bounds: { x: 10, y: 60, width: 60, height: 30 } }
  ])
  engine.fail('out of memory')
  expect(await runBoxedOCR(shot)).toMatchObject({
    blocks: [],
    available: false,
    degradedReason: 'ocr_failed'
  })
  expect((await runBoxedOCR(path.join(PROFILE, 'gone.png'))).available).toBe(false)
})
