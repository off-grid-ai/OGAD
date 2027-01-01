// A behaviour-faithful llama-server EXECUTABLE for tests that start the real engine owners
// (LLMService, the decision runtime). It is installed under an OFFGRID_BIN_DIR, spawned by the
// product's own launch code, and speaks the endpoints those owners probe. Everything above the
// process boundary is our real code.
//
// The test steers it through files beside the binary, the way a real engine is steered by its
// model: `hold` keeps /health at 503 "Loading model" (a slow load), `<folder>.fails` makes that engine
// end while it loads, with its own words, `reply.json` is the body of every
// POST, `chat-template` is the model's chat template that /props reports (a thinking model's
// template mentions `enable_thinking`), `context` is the window it reports, and `launches.log` records every start as `<engine folder> <pid> <args>`. With `brain`
// (a URL), every generation request is answered by the test's in-process model (useModelBrain):
// the process stays real, the tokens come from the test, and a client that hangs up aborts it.
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { installOgaiEngines } from './fake-ogai-engines'

const SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const args = process.argv.slice(2)
const valueAfter = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
const root = path.dirname(__dirname)
const folder = path.basename(__dirname)
const model = path.basename(valueAfter('-m') || 'model.gguf')
// The device probe (Linux and Windows, before choosing Vulkan or CUDA) lists this machine's
// devices and exits. The machine has one GPU, as a Mac has Metal, so every OS walks the same
// engine ladder: the GPU engine first, then CPU.
if (args.includes('--list-devices')) {
  fs.appendFileSync(path.join(root, 'probes.log'), folder + ' ' + process.pid + ' ' + args.join(' ') + '\\n')
  const device = folder.endsWith('-cuda') ? 'CUDA0' : 'Vulkan0'
  process.stdout.write('Available devices:\\n  ' + device + ': Fake GPU (8192 MiB, 8000 MiB free)\\n')
  process.exit(0)
}
fs.appendFileSync(path.join(root, 'launches.log'), folder + ' ' + process.pid + ' ' + args.join(' ') + '\\n')
const fails = path.join(root, folder + '.fails')
if (fs.existsSync(fails)) {
  const { says, when } = JSON.parse(fs.readFileSync(fails, 'utf8'))
  if (args.join(' ').includes(when)) {
    process.stderr.write(says + '\\n')
    process.exit(1)
  }
}
// The OpenVINO build writes the compiled model into its cache folder while it loads; \`no-cache-write\`
// makes that write fail, as a full or read-only disk does.
const ovCache = process.env.GGML_OPENVINO_COMPILED_MODEL_CACHE_DIR
if (ovCache && !fs.existsSync(path.join(root, 'no-cache-write'))) {
  fs.mkdirSync(ovCache, { recursive: true })
  fs.writeFileSync(path.join(ovCache, model + '.blob'), 'compiled')
}
const held = () => fs.existsSync(path.join(root, 'hold'))
// llama-server prints while it loads; the owner treats a silent engine as stalled.
const progress = setInterval(() => process.stderr.write('.'), 100)
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}
const server = http.createServer((req, res) => {
  if (req.url === '/health') return held() ? json(res, 503, { error: { message: 'Loading model' } }) : json(res, 200, { status: 'ok' })
  if (held()) return json(res, 503, { error: { message: 'Loading model' } })
  if (req.url === '/props') {
    const template = path.join(root, 'chat-template')
    const context = path.join(root, 'context')
    return json(res, 200, { modalities: { vision: args.includes('--mmproj') }, chat_template_caps: { supports_tools: true }, ...(fs.existsSync(template) ? { chat_template: fs.readFileSync(template, 'utf8') } : {}), ...(fs.existsSync(context) ? { default_generation_settings: { n_ctx: Number(fs.readFileSync(context, 'utf8')) } } : {}) })
  }
  if (req.url === '/v1/models') return json(res, 200, { data: [{ id: model }] })
  const brain = path.join(root, 'brain')
  if (fs.existsSync(brain)) {
    const upstream = http.request(fs.readFileSync(brain, 'utf8') + req.url, { method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode || 500, answer.headers)
      // The model's reply dying mid-way reaches the client as the engine dying mid-way.
      answer.on('aborted', () => res.destroy())
      answer.on('error', () => res.destroy())
      answer.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    res.on('close', () => { if (!res.writableEnded) upstream.destroy() })
    return req.pipe(upstream)
  }
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    fs.appendFileSync(path.join(root, 'requests.log'), req.method + ' ' + req.url + ' ' + body.replace(/\\n/g, ' ') + '\\n')
    const reply = path.join(root, 'reply.json')
    if (fs.existsSync(reply)) return json(res, 200, JSON.parse(fs.readFileSync(reply, 'utf8')))
    json(res, 200, { choices: [{ message: { role: 'assistant', content: 'ok' } }] })
  })
})
server.listen(Number(valueAfter('--port')), '127.0.0.1')
const stop = () => {
  clearInterval(progress)
  server.closeAllConnections()
  server.close(() => process.exit(0))
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
`

export interface FakeLlamaEngine {
  binDir: string
  /** Keep the engine loading (503) until release(). */
  hold(): void
  release(): void
  /** Make the engine in `folder` run out of memory while loading; with `whenArgsInclude`, only
   *  the launches whose arguments contain that text (one owner's launch, not another's). */
  outOfMemory(folder: string, whenArgsInclude?: string): void
  /** The same, with the engine's own words for any other reason. */
  failLoad(folder: string, says: string, whenArgsInclude?: string): void
  /** The engine in `folder` loads again. */
  mend(folder: string): void
  /** The JSON body the engine answers every POST with. */
  reply(body: unknown): void
  /** The chat engine can no longer be ended, as one stuck in a GPU driver call. */
  stuck(): void
  /** Make the OpenVINO build's compiled model cache write fail. */
  noCacheWrite(): void
  /** Every server start so far, oldest first; device probes are in probes(). */
  launches(): { folder: string; pid: number; args: string[] }[]
  /** Every `--list-devices` probe so far, oldest first (Linux and Windows run one before a start). */
  probes(): { folder: string; pid: number; args: string[] }[]
  /** Every non-probe request the engine served: method, path and body. */
  requests(): string[]
}

function launchOf(line: string): { folder: string; pid: number; args: string[] } {
  const [folder = '', pid = '0', ...args] = line.split(' ')
  return { folder, pid: Number(pid), args }
}

/** Install the fake as `<binDir>/<folder>/llama-server` for each engine folder given, and as OGAI-E's engines, which
 *  chat runs on. */
export function installFakeLlamaEngine(
  binDir: string,
  folders: string[] = ['llama'],
  binaryName = 'llama-server'
): FakeLlamaEngine {
  for (const folder of folders) {
    const executable = path.join(binDir, folder, binaryName)
    fs.mkdirSync(path.dirname(executable), { recursive: true })
    fs.writeFileSync(executable, SCRIPT)
    fs.chmodSync(executable, 0o755)
  }
  // An installed app carries OGAI-E's engines among its resources.
  const resources = path.join(binDir, 'resources')
  installOgaiEngines(path.join(resources, 'ogai-e'), binDir)
  process.env.OFFGRID_RESOURCE_DIR = resources
  const read = (name: string): string[] => {
    try {
      return fs.readFileSync(path.join(binDir, name), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const failLoad = (folder: string, says: string, when = ''): void =>
    fs.writeFileSync(path.join(binDir, `${folder}.fails`), JSON.stringify({ says, when }))
  return {
    binDir,
    hold: () => fs.writeFileSync(path.join(binDir, 'hold'), ''),
    release: () => fs.rmSync(path.join(binDir, 'hold'), { force: true }),
    outOfMemory: (folder, whenArgsInclude) =>
      failLoad(
        folder,
        'ggml_backend_cuda_buffer_type_alloc_buffer: allocating 4096.00 MiB on device 0: cudaMalloc failed: out of memory',
        whenArgsInclude
      ),
    failLoad,
    mend: (folder) => fs.rmSync(path.join(binDir, `${folder}.fails`), { force: true }),
    reply: (body) => fs.writeFileSync(path.join(binDir, 'reply.json'), JSON.stringify(body)),
    stuck: () => fs.writeFileSync(path.join(binDir, 'stuck'), ''),
    noCacheWrite: () => fs.writeFileSync(path.join(binDir, 'no-cache-write'), ''),
    launches: () => read('launches.log').map(launchOf),
    probes: () => read('probes.log').map(launchOf),
    requests: () => read('requests.log')
  }
}

/** One generation request as the model sees it. `signal` aborts when the client hangs up. */
export interface BrainRequest {
  path: string
  body: Record<string, unknown>
  /** The text of every message, joined: what the prompt asks. */
  prompt: string
  signal: AbortSignal
}

/** A reply richer than text: reasoning, native tool calls, a finish reason, or a raw JSON body
 *  (how likely each token was, say). */
export type BrainReply =
  | string
  | { json: unknown }
  | {
      content?: string
      /** Content as these exact stream frames, the way the engine sends tokens. */
      contentDeltas?: string[]
      reasoning?: string
      toolCalls?: Array<{ id?: string; name: string; arguments: unknown }>
      finishReason?: string
      /** Stream the content, then drop the connection: the engine went away mid-reply. */
      dropAfterContent?: boolean
      /** Write content frames as the test produces them (a slow model); the reply ends when it
       *  resolves. `signal` aborts when the client hangs up. */
      stream?: (write: (delta: string) => void, signal: AbortSignal) => Promise<void>
    }

export interface ModelBrain {
  /** Every request answered so far, oldest first. */
  requests: BrainRequest[]
  close(): Promise<void>
}

const messageText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? '').join('\n')
      : ''

/**
 * Answer the engine's generation requests from the test: `answer` returns the reply text (or
 * throws to fail it with a 500). Chat requests get an OpenAI-shaped reply, streamed when asked.
 */
export async function useModelBrain(
  engine: FakeLlamaEngine,
  answer: (request: BrainRequest) => BrainReply | Promise<BrainReply>
): Promise<ModelBrain> {
  const requests: BrainRequest[] = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', async () => {
      const controller = new AbortController()
      res.on('close', () => {
        if (!res.writableEnded) controller.abort(new Error('client hung up'))
      })
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>
      const messages = (body.messages as Array<{ content?: unknown }> | undefined) ?? []
      const request: BrainRequest = {
        path: req.url ?? '',
        body,
        prompt: [
          ...messages.map((message) => messageText(message.content)),
          messageText(body.prompt)
        ].join('\n'),
        signal: controller.signal
      }
      requests.push(request)
      let reply: BrainReply
      try {
        reply = await answer(request)
      } catch (error) {
        if (!res.writableEnded && !controller.signal.aborted) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: (error as Error).message } }))
        }
        return
      }
      if (controller.signal.aborted) return
      if (typeof reply === 'object' && 'json' in reply) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(reply.json))
        return
      }
      const turn: Exclude<BrainReply, string | { json: unknown }> =
        typeof reply === 'string' ? { content: reply } : reply
      const toolCalls = (turn.toolCalls ?? []).map((call, index) => ({
        index,
        id: call.id ?? `call_${index}`,
        type: 'function',
        function: {
          name: call.name,
          arguments:
            typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments)
        }
      }))
      const finish = turn.finishReason ?? (toolCalls.length ? 'tool_calls' : 'stop')
      if (body.stream === true) {
        const frame = (delta: Record<string, unknown>, reason: string | null = null): string =>
          `data: ${JSON.stringify({ choices: [{ delta, finish_reason: reason }] })}\n\n`
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (turn.reasoning) res.write(frame({ reasoning_content: turn.reasoning }))
        for (const delta of turn.contentDeltas ?? []) res.write(frame({ content: delta }))
        if (turn.stream) {
          try {
            await turn.stream((delta) => {
              if (!res.writableEnded && !res.destroyed) res.write(frame({ content: delta }))
            }, controller.signal)
          } catch (error) {
            // A stream that stops because the client hung up is the expected cancellation; any
            // other failure ends the response, as a crashed engine would.
            if (!controller.signal.aborted) res.destroy(error as Error)
            return
          }
          if (controller.signal.aborted || res.destroyed) return
        }
        if (turn.content) res.write(frame({ content: turn.content }))
        if (turn.dropAfterContent) {
          // The frames reach the client first; then the engine is gone.
          setTimeout(() => res.destroy(), 50)
          return
        }
        if (toolCalls.length) res.write(frame({ tool_calls: toolCalls }))
        res.write(frame({}, finish))
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          content: turn.content ?? '',
          choices: [
            {
              message: {
                role: 'assistant',
                content: turn.content ?? '',
                ...(turn.reasoning ? { reasoning_content: turn.reasoning } : {}),
                ...(toolCalls.length ? { tool_calls: toolCalls } : {})
              },
              finish_reason: finish
            }
          ]
        })
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  fs.writeFileSync(
    path.join(engine.binDir, 'brain'),
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  )
  return {
    requests,
    close: () => {
      fs.rmSync(path.join(engine.binDir, 'brain'), { force: true })
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

/** A minimal valid GGUF file (magic + padding), as the model import checks it. */
export function writeGguf(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  const bytes = Buffer.alloc(2048, 7)
  bytes.write('GGUF')
  fs.writeFileSync(file, bytes)
  return file
}

export async function unusedPort(): Promise<number> {
  const probe = http.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/** True while a process with this pid exists. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * The app's own chat engine for a gateway suite: a chat model on disk, made active the way the
 * app's import does, and the llama-server stand-in installed where OGAI-E looks for its engines.
 * The app starts it itself on the first chat. Every generation request is passed to `upstream` (the
 * suite's own model, with its own timing), so the suite drives the reply while the engine start stays
 * the app's real one.
 */
export async function appChatEngineThrough(
  root: string,
  upstream: string,
  binDir = path.join(root, 'engine-bin')
): Promise<{ engine: FakeLlamaEngine; model: string }> {
  process.env.OFFGRID_BIN_DIR = binDir
  const engine = installFakeLlamaEngine(binDir)
  fs.writeFileSync(path.join(binDir, 'brain'), upstream)
  const manager = await import('../../models-manager')
  const model = await manager.importLocalModel(writeGguf(path.join(root, 'fixtures'), 'chat.gguf'))
  if (!model.id || !(await manager.setActiveModel(model.id)).success)
    throw new Error('The suite chat model could not be made active.')
  return { engine, model: model.id }
}

let answering: FakeLlamaEngine | null = null

/**
 * The app's chat, loaded through OGAI-E as a person's is, with its replies coming from the suite's model
 * on `port` (harness/fake-llama-server). The engine joins the suite's own programs, when it has set a folder
 * for them. Called again, it moves the loaded chat to another port. `readsPictures` gives the model a vision file.
 */
export async function chatAnsweredBy(
  port: number,
  { readsPictures = false }: { readsPictures?: boolean } = {}
): Promise<void> {
  const upstream = `http://127.0.0.1:${port}`
  if (answering) {
    fs.writeFileSync(path.join(answering.binDir, 'brain'), upstream)
    return
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-chat-'))
  answering = (await appChatEngineThrough(root, upstream, process.env.OFFGRID_BIN_DIR)).engine
  const { llm } = await import('../../llm')
  if (readsPictures) {
    const { modelMetadataFile } = await import('../../model-paths')
    const active = modelMetadataFile('active-model.json')
    const mmproj = path.basename(writeGguf(llm.getModelsDir(), 'mmproj-chat.gguf'))
    fs.writeFileSync(
      active,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(active, 'utf8')), mmproj })
    )
  }
  await llm.init()
}
