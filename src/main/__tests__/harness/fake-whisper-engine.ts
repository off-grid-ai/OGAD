// The Whisper program (whisper-server) for tests that transcribe through the real SDK, OGAI-E server and app. It is a
// small script in the place of the real one, started by the engine service with a model file. It "hears" what the test
// says it does, whatever the recording, as the real one writes a word even for silence.
//
// The test steers it through files beside it: `heard.json` is what it hears, `hold` makes a recording wait until it is
// gone, `fail` is an error that answers every recording. `requests.log` has every recording it was given, with the model that heard it.
import fs from 'node:fs'
import path from 'node:path'
import { installOgaiEngines } from './fake-ogai-engines'

const SCRIPT = `#!${process.execPath}
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const args = process.argv.slice(2)
const after = (flag) => args[args.indexOf(flag) + 1]
const model = path.basename(after('-m'))
const at = (name) => path.join(__dirname, name)
const log = (line) => fs.appendFileSync(at('requests.log'), JSON.stringify(line) + '\\n')
http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk)).on('end', async () => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (req.method === 'GET') return send(200, { status: 'ok' })
    const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } }).formData()
    const file = form.get('file')
    const id = Math.random().toString(36).slice(2)
    const sound = Buffer.from(await file.arrayBuffer()).subarray(44).toString('base64')
    log({ event: 'start', id, model, sound, seconds: (file.size - 44) / 32000, language: form.get('language') ?? undefined, prompt: form.get('prompt') ?? undefined })
    let left = false
    res.on('close', () => { left = !res.writableEnded })
    while (fs.existsSync(at('hold')) && !left) await new Promise((resolve) => setTimeout(resolve, 10))
    if (left) return log({ event: 'left', id, model })
    if (fs.existsSync(at('fail'))) return send(500, { error: fs.readFileSync(at('fail'), 'utf8') })
    const heard = JSON.parse(fs.readFileSync(at('heard.json'), 'utf8'))
    const parts = [typeof heard === 'string' ? heard : heard[model] ?? ''].flat()
    log({ event: 'end', id, model })
    send(200, { language: 'english', text: parts.map((part) => ' ' + part + '\\n').join(''), segments: parts.map((text, id) => ({ id, start: id, end: id + 1, text: ' ' + text })) })
  })
}).listen(Number(after('--port')), '127.0.0.1')
process.on('SIGTERM', () => { log({ event: 'freed', model }); process.exit(0) })
`

export interface HeardRecording {
  /** `left`: whoever asked went away first. `freed`: the engine service stopped the program, and its memory is back. */
  event: 'start' | 'end' | 'left' | 'freed'
  id?: string
  /** The model file that heard it. */
  model: string
  seconds?: number
  /** The samples it was given, as base64. */
  sound?: string
  language?: string
  prompt?: string
}

/** What it hears: the same words from every model, or each model file's own; a list is one text for each timed part. */
export type Heard = string | Record<string, string | string[]>

export interface FakeWhisperEngine {
  hears(heard: Heard): void
  /** Recordings wait until release(). */
  hold(): void
  release(): void
  /** Every recording fails with this, until it is called with nothing. */
  fails(error?: string): void
  /** What happened so far, oldest first. */
  log(): HeardRecording[]
  /** The recordings it was given. */
  requests(): HeardRecording[]
}

/** Put it among the app's own engine programs in `binDir`, with OGAI-E's folder beside them as an installed app has. */
export function installFakeWhisper(
  binDir: string,
  heard: Heard,
  resources = path.join(binDir, 'resources')
): FakeWhisperEngine {
  const dir = path.join(binDir, 'whisper')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'whisper-server'), SCRIPT, { mode: 0o755 })
  const at = (name: string): string => path.join(dir, name)
  installOgaiEngines(path.join(resources, 'ogai-e'), binDir)
  process.env.OFFGRID_RESOURCE_DIR = resources
  const hears = (next: Heard): void => fs.writeFileSync(at('heard.json'), JSON.stringify(next))
  hears(heard)
  const log = (): HeardRecording[] =>
    fs.existsSync(at('requests.log'))
      ? fs
          .readFileSync(at('requests.log'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as HeardRecording)
      : []
  return {
    hears,
    hold: () => fs.writeFileSync(at('hold'), ''),
    release: () => fs.rmSync(at('hold'), { force: true }),
    fails: (error) =>
      error ? fs.writeFileSync(at('fail'), error) : fs.rmSync(at('fail'), { force: true }),
    log,
    requests: () => log().filter(({ event }) => event === 'start')
  }
}

/** A 16 kHz mono WAV of these seconds: a clear tone where someone speaks, or silence. */
export function wavOf(...parts: { seconds: number; spoken: boolean }[]): Buffer {
  const count = parts.reduce((sum, { seconds }) => sum + seconds * 16_000, 0)
  const wav = Buffer.alloc(44 + count * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + count * 2, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16_000, 24)
  wav.writeUInt32LE(32_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(count * 2, 40)
  let at = 44
  for (const { seconds, spoken } of parts)
    for (let i = 0; i < seconds * 16_000; i++, at += 2)
      if (spoken) wav.writeInt16LE(Math.round(Math.sin(i / 4) * 9000), at)
  return wav
}
export const spokenWav = (seconds = 2): Buffer => wavOf({ seconds, spoken: true })
