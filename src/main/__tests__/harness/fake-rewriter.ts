// The program that writes a text again (OGAI-E's ONNX engine with a small T5), for tests that correct grammar through the
// real app, SDK and OGAI-E server. A small script stands in for it: it knows the corrections the test gives it, and
// writes any other text again as it was.
import fs from 'node:fs'
import path from 'node:path'

const SCRIPT = `#!${process.execPath}
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const args = process.argv.slice(2)
const after = (flag) => args[args.indexOf(flag) + 1]
const at = (name) => path.join(__dirname, name)
fs.appendFileSync(at('starts.log'), after('--model-path') + '\\n')
if (!fs.existsSync(after('--model-path'))) process.exit(1)
http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (req.url === '/health') return send(200, { status: 'ok' })
    if (req.url !== '/rewrite') return send(404, { error: 'not found' })
    const { text } = JSON.parse(Buffer.concat(chunks))
    fs.appendFileSync(at('asked.log'), JSON.stringify(text) + '\\n')
    if (fs.existsSync(at('hold'))) return
    const known = JSON.parse(fs.readFileSync(at('corrections.json'), 'utf8'))
    send(200, { text: known[text] ?? text, finish_reason: 'stop', prompt_tokens: 1, completion_tokens: 1 })
  })
}).listen(Number(after('--port')), '127.0.0.1')
process.on('SIGTERM', () => process.exit(0))
`

export interface FakeRewriter {
  /** Every text it was asked to write again. */
  asked(): string[]
  /** The model file of each start. */
  starts(): string[]
  /** It answers nothing until it is told false. */
  hold(on: boolean): void
}

export function installFakeRewriter(
  binDir: string,
  corrections: Record<string, string>
): FakeRewriter {
  const dir = path.join(binDir, 'ort-server')
  fs.mkdirSync(dir, { recursive: true })
  const at = (name: string): string => path.join(dir, name)
  const lines = (name: string): string[] =>
    fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8').split('\n').filter(Boolean) : []
  fs.writeFileSync(at(process.platform === 'win32' ? 'ort-server.exe' : 'ort-server'), SCRIPT, {
    mode: 0o755
  })
  fs.writeFileSync(at('corrections.json'), JSON.stringify(corrections))
  return {
    asked: () => lines('asked.log').map((line) => JSON.parse(line) as string),
    starts: () => lines('starts.log'),
    hold: (on) => (on ? fs.writeFileSync(at('hold'), '') : fs.rmSync(at('hold'), { force: true }))
  }
}
