// The programs voices run on, for tests that speak through the real app, SDK and OGAI-E server: the ONNX engine
// (Kokoro and Piper), ExecuTorch, and eSpeak NG. Each is a small script in the place of the real one. Every voice says
// a steady tone, as long as the words it was given. Words sound as their own letters, in capitals. The ONNX engine also
// listens: for each 80 ms it gives 96 numbers, how loud each pitch in it was, once it has heard ten of them.
//
// The test steers them through files beside each: `fail` makes every request fail with that error, `hold` makes one wait
// until it is gone, `pace` is how many samples a letter takes, `takes` how many ms a request does, and `high` is what is said in a high tone. `requests.log`
// has every request, with the model that answered it.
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
const RATE = 24000
const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : undefined)
const tone = (letters, said) => {
  const hertz = said === read('high') ? 1800 : 300
  return Float32Array.from({ length: Math.ceil(letters * Number(read('pace') ?? 2400)) }, (_, i) => Math.sin((2 * Math.PI * hertz * i) / RATE) / 2)
}
// Told so before it starts, this one gives back clips with no sound, as some graphics chips do. The next is well.
const silent = fs.existsSync(at('silent'))
// It does not start on a chip that is broken.
if ((read('broken') ?? '').split(' ').includes(process.env.FAKE_CHIP)) process.exit(1)
if (silent) fs.rmSync(at('silent'))
const wav = (samples) => {
  const out = Buffer.alloc(44 + samples.length * 2)
  out.write('RIFF', 0); out.writeUInt32LE(out.length - 8, 4); out.write('WAVEfmt ', 8)
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22)
  out.writeUInt32LE(RATE, 24); out.writeUInt32LE(RATE * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34)
  out.write('data', 36); out.writeUInt32LE(samples.length * 2, 40)
  samples.forEach((sample, i) => out.writeInt16LE(Math.round(sample * 32767), 44 + i * 2))
  return out
}
const tokenizer = path.join(path.dirname(path.dirname(model)), 'tokenizer.json')
const symbols = []
if (fs.existsSync(tokenizer)) for (const [symbol, id] of Object.entries(JSON.parse(fs.readFileSync(tokenizer, 'utf8')).model.vocab)) symbols[id] = symbol
const run = (raw) => {
  let from = 4 + raw.readUInt32LE(0)
  const { tensors } = JSON.parse(raw.toString('utf8', 4, from))
  const numbers = {}
  for (const { name, type, dims } of tensors) {
    const bytes = dims.reduce((all, side) => all * side, 1) * (type === 'int64' ? 8 : 4)
    numbers[name] = raw.subarray(from, from + bytes)
    from += bytes
  }
  const ids = numbers.input_ids ?? numbers.input
  const input = Array.from({ length: ids.length / 8 }, (_, i) => symbols[Number(ids.readBigInt64LE(i * 8))] ?? '').join('').replaceAll('$', '').trim()
  return {
    asked: { ...(numbers.style ? { input, style: numbers.style.toString('hex', 0, 64) } : {}) },
    answer: () => {
      const samples = tone(input.length || ids.length / 8, input)
      if (silent) samples.fill(0)
      const header = Buffer.from(JSON.stringify({ tensors: [{ name: numbers.style ? 'waveform' : 'output', type: 'float32', dims: [1, samples.length] }] }))
      const length = Buffer.alloc(4)
      length.writeUInt32LE(header.length)
      return ['application/octet-stream', Buffer.concat([length, header, Buffer.from(samples.buffer)])]
    }
  }
}
const speech = (raw) => {
  const asked = JSON.parse(raw)
  return { asked, answer: () => ['audio/wav', wav(tone(asked.input.length, asked.input))] }
}
// Ten steps of sound make the first row, and each one after makes the next; a named stream carries on.
const heard = {}
const hear = (raw, stream) => {
  const before = stream ? (heard[stream] ?? 0) : 0
  const steps = Math.floor(raw.length / 2560)
  if (stream) heard[stream] = before + steps
  const embeddings = []
  for (let step = Math.max(0, 9 - before); step < steps; step++)
    embeddings.push(Array.from({ length: 96 }, (_, pitch) => {
      let [sin, cos] = [0, 0]
      for (let i = 0; i < 1280; i++) {
        const angle = (2 * Math.PI * 40 * (pitch + 1) * i) / 16000
        const sample = raw.readInt16LE((step * 1280 + i) * 2) / 32768
        sin += sample * Math.sin(angle); cos += sample * Math.cos(angle)
      }
      return Math.log(1e-3 + Math.hypot(sin, cos) / 640)
    }))
  return { answer: () => ['application/json', JSON.stringify({ embeddings })] }
}
const routes = { '/hear': hear, '/run': run, '/audio/speech': speech, '/v1/audio/speech': speech }
http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk)).on('end', async () => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (req.url === '/health') return send(200, { status: 'ok' })
    if (req.url === '/ran_on') return send(200, { CPU: { type: 'CPU', ops: 1 } })
    const { pathname, searchParams } = new URL(req.url, 'http://engine')
    if (!routes[pathname]) return send(404, { error: 'not found' })
    const { asked, answer } = routes[pathname](Buffer.concat(chunks), searchParams.get('stream'))
    if (asked) fs.appendFileSync(at('requests.log'), JSON.stringify({ ...asked, model }) + '\\n')
    await new Promise((resolve) => setTimeout(resolve, Number(read('takes') ?? 0)))
    while (fs.existsSync(at('hold'))) await new Promise((resolve) => setTimeout(resolve, 10))
    if (asked && read('fail')) return send(500, { error: read('fail') })
    const [type, body] = answer()
    res.writeHead(200, { 'content-type': type }).end(body)
  })
}).listen(Number(after('--port')), '127.0.0.1')
process.on('SIGTERM', () => process.exit(0))
`

/** Says each letter as itself, in capitals: small letters are sounds the English rules change. */
const ESPEAK = `#!${process.execPath}
let words = ''
process.stdin.on('data', (chunk) => { words += chunk }).on('end', () => process.stdout.write([...words.trim().toUpperCase()].join('_')))
`

export interface FakeVoiceEngine {
  /** Every request fails with this, until it is told null. */
  fail(error: string | null): void
  /** The chips this engine does not start on. */
  broken(chips: string[]): void
  /** The next engine to start gives back clips with no sound in them. */
  silent(): void
  hold(): void
  /** Forgets the requests so far. */
  clear(): void
  release(): void
  /** How many samples each letter takes. */
  pace(samples: number): void
  /** How long each request takes. */
  takes(ms: number): void
  /** What is said in a high tone, as the engine reads it. Everything else is low. */
  high(words: string): void
  /** Every request so far, oldest first. A Piper model is asked for sounds alone. */
  requests(): { model: string; input?: string; voice?: string }[]
}

const STYLES = path.join(process.cwd(), 'node_modules/ogai-e/voices')
const speakers = new Map<string, string>()

/** Whose style this is, from the voices OGAI-E carries. */
function speakerOf(style: string): string | undefined {
  if (!speakers.has(style)) {
    const start = Buffer.from(style, 'hex')
    const file = fs
      .readdirSync(STYLES)
      .find(
        (name) => name.endsWith('.bin') && fs.readFileSync(path.join(STYLES, name)).includes(start)
      )
    if (file) speakers.set(style, path.basename(file, '.bin'))
  }
  return speakers.get(style)
}

function engineIn(dir: string): FakeVoiceEngine {
  const at = (name: string): string => path.join(dir, name)
  return {
    fail: (error) =>
      error === null ? fs.rmSync(at('fail'), { force: true }) : fs.writeFileSync(at('fail'), error),
    pace: (samples) => fs.writeFileSync(at('pace'), String(samples)),
    takes: (ms) => fs.writeFileSync(at('takes'), String(ms)),
    high: (words) => fs.writeFileSync(at('high'), words),
    broken: (chips) => fs.writeFileSync(at('broken'), chips.join(' ')),
    silent: () => fs.writeFileSync(at('silent'), ''),
    hold: () => fs.writeFileSync(at('hold'), ''),
    clear: () => fs.rmSync(at('requests.log'), { force: true }),
    release: () => fs.rmSync(at('hold'), { force: true }),
    requests: () =>
      fs.existsSync(at('requests.log'))
        ? fs
            .readFileSync(at('requests.log'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
            .map(({ style, ...asked }) => (style ? { ...asked, voice: speakerOf(style) } : asked))
        : []
  }
}

/** Put them among the engine programs in `binDir`, before the app starts OGAI-E. */
export function installFakeVoiceEngines(
  binDir: string,
  { executorch = true } = {}
): { onnx: FakeVoiceEngine; executorch: FakeVoiceEngine } {
  const install = (name: string, script: string): string => {
    const dir = path.join(binDir, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 })
    return dir
  }
  install('espeak-ng', ESPEAK)
  if (executorch) install('executorch-speech', SCRIPT)
  return {
    onnx: engineIn(install('ort-server', SCRIPT)),
    executorch: engineIn(path.join(binDir, 'executorch-speech'))
  }
}

export const KOKORO_PACKAGE = 'onnx-community/Kokoro-82M-v1.0-ONNX'

/** What Hugging Face has for Kokoro's ONNX package, by file name. */
export const KOKORO_FILES: Record<string, string> = {
  'config.json': JSON.stringify({ model_type: 'style_text_to_speech_2' }),
  'tokenizer.json': JSON.stringify({
    model: {
      vocab: Object.fromEntries(
        [...'$ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ,.!?'].map((symbol, i) => [symbol, i])
      )
    }
  }),
  'tokenizer_config.json': '{}',
  'onnx/model_quantized.onnx': 'weights for a processor',
  'onnx/model.onnx': 'whole weights',
  'onnx/model_fp16.onnx': 'half weights'
}

/** Kokoro's files on disk, as a download leaves them. Returns the weights file. */
export function writeKokoro(modelsDir: string, weights = 'model.onnx'): string {
  const home = path.join(modelsDir, '.cache', KOKORO_PACKAGE)
  fs.mkdirSync(path.join(home, 'onnx'), { recursive: true })
  for (const [name, text] of Object.entries(KOKORO_FILES))
    if (!name.startsWith('onnx/')) fs.writeFileSync(path.join(home, name), text)
  const file = path.join(home, 'onnx', weights)
  fs.writeFileSync(file, 'weights')
  return file
}

/** A Piper voice's files on disk, as a download leaves them. Returns its model file. */
export function writePiper(modelsDir: string, file: string): string {
  const model = path.join(modelsDir, 'piper', path.basename(file))
  fs.mkdirSync(path.dirname(model), { recursive: true })
  fs.writeFileSync(model, 'a voice')
  const phoneme_id_map = Object.fromEntries(
    [...'_^$ABCDEFGHIJKLMNOPQRSTUVWXYZ ,.!?'].map((symbol, i) => [symbol, [i]])
  )
  const config = { audio: { sample_rate: 22_050 }, espeak: { voice: 'de' }, phoneme_id_map }
  fs.writeFileSync(`${model}.json`, JSON.stringify(config))
  return model
}
