// The search engine program (ort-server) for tests that run search through the real SDK, OGAI-E server and app. It is
// a small script in the place of the real one, started by the engine service with a model file. Texts that share words
// get close vectors, and a passage scores higher for each word it shares with the question, so a real search over it
// finds what a person would expect. A picture sent to /read has the words the test put in `page` on it.
//
// The test steers it through files beside it: `hold` makes a request wait until it is gone, `fail` is an error that
// answers the next request, once. `requests.log` has every request, with the model that answered it.
import fs from 'node:fs'
import path from 'node:path'

const SCRIPT = `#!${process.execPath}
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const args = process.argv.slice(2)
const after = (flag) => args[args.indexOf(flag) + 1]
const model = after('--model-path')
const at = (name) => path.join(__dirname, name)
const words = (text) => [...new Set(text.toLowerCase().match(/[\\p{L}\\p{N}]+/gu) ?? [])]
const vector = (text) => {
  const out = new Array(384).fill(0)
  out[0] = 0.1
  for (const word of words(text)) {
    let hash = 7
    for (const letter of word) hash = (hash * 31 + letter.codePointAt(0)) % 383
    out[1 + hash] += 1
  }
  const length = Math.hypot(...out)
  return out.map((value) => value / length)
}
const routes = {
  '/health': () => ({ status: 'ok' }),
  '/read': () => {
    const text = fs.existsSync(at('page')) ? fs.readFileSync(at('page'), 'utf8') : ''
    const blocks = text.split('\\n').filter(Boolean).map((line, i) => ({
      text: line, confidence: 0.9, bounds: { x: 10, y: 20 + 40 * i, width: 10 * line.length, height: 30 }
    }))
    return { width: 800, height: 600, text, blocks }
  },
  '/ran_on': () => ({ CPU: { type: 'CPU', ops: 1 } }),
  '/embeddings': ({ input }) => ({
    object: 'list',
    data: [input].flat().map((text, index) => ({ object: 'embedding', index, embedding: vector(text) }))
  }),
  '/rerank': ({ query, documents }) => {
    const asked = words(query)
    const score = (text) => 4 * words(text).filter((word) => asked.includes(word)).length - 4
    return {
      results: documents
        .map((text, index) => ({ index, relevance_score: score(text) }))
        .sort((a, b) => b.relevance_score - a.relevance_score)
    }
  }
}
http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk)).on('end', async () => {
    const send = (status, body) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const route = req.url.replace(/^\\/v1/, '')
    if (!routes[route]) return send(404, { error: 'not found' })
    const sent = Buffer.concat(chunks)
    const picture = route === '/read'
    if (picture && sent.toString('latin1', 1, 4) !== 'PNG') return send(400, { error: 'not a picture' })
    const body = chunks.length && !picture ? JSON.parse(sent.toString()) : {}
    if (req.method === 'POST') {
      fs.appendFileSync(at('requests.log'), JSON.stringify({ ...body, route, model }) + '\\n')
      while (fs.existsSync(at('hold'))) await new Promise((resolve) => setTimeout(resolve, 10))
      if (fs.existsSync(at('fail-on')) && [body.input].flat().some((text) => text?.includes(fs.readFileSync(at('fail-on'), 'utf8'))))
        return send(500, { error: 'this text can not be read' })
      if (fs.existsSync(at('fail'))) {
        const error = fs.readFileSync(at('fail'), 'utf8')
        fs.rmSync(at('fail'))
        return send(500, { error })
      }
    }
    send(200, routes[route](body))
  })
}).listen(Number(after('--port')), '127.0.0.1')
process.on('SIGTERM', () => process.exit(0))
`

export interface FakeSearchEngine {
  /** Requests wait until release(). */
  hold(): void
  release(): void
  /** The next request fails with this, once. */
  fail(error: string): void
  /** Every request with this text in it fails, until it is told null. */
  failOn(text: string | null): void
  /** The words on every picture from now on, a line each. */
  page(text: string): void
  /** Every request so far, oldest first. */
  requests(): {
    route: string
    model: string
    input?: string | string[]
    keep_end_token?: boolean
    query?: string
    documents?: string[]
  }[]
}

/** Put it among the engine programs in `binDir`, before the app starts OGAI-E. */
export function installFakeSearchEngine(binDir: string): FakeSearchEngine {
  const dir = path.join(binDir, 'ort-server')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'ort-server'), SCRIPT, { mode: 0o755 })
  return {
    hold: () => fs.writeFileSync(path.join(dir, 'hold'), ''),
    release: () => fs.rmSync(path.join(dir, 'hold'), { force: true }),
    fail: (error) => fs.writeFileSync(path.join(dir, 'fail'), error),
    failOn: (text) =>
      text === null
        ? fs.rmSync(path.join(dir, 'fail-on'), { force: true })
        : fs.writeFileSync(path.join(dir, 'fail-on'), text),
    page: (text) => fs.writeFileSync(path.join(dir, 'page'), text),
    requests: () => {
      const log = path.join(dir, 'requests.log')
      if (!fs.existsSync(log)) return []
      return fs
        .readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    }
  }
}

/** A search model's files on disk, complete, as a download leaves them. Returns its weights file. */
export function writeSearchModel(modelsDir: string, id: string, weight = 'model.onnx'): string {
  const folder = path.join(modelsDir, '.cache', id)
  fs.mkdirSync(path.join(folder, 'onnx'), { recursive: true })
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json'])
    fs.writeFileSync(path.join(folder, name), '{}')
  const file = path.join(folder, 'onnx', weight)
  fs.writeFileSync(file, 'weights')
  return file
}
