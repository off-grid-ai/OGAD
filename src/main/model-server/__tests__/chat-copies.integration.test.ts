// Chat models that another engine than llama.cpp runs, asked for on /v1/run. The route, the SDK and OGAI-E are the real
// ones; the engine programs, and the app's own chat behind the route, are stand-ins.
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CATALOG } from '@offgrid/models'
import { installOgaiEngines } from '../../__tests__/harness/fake-ogai-engines'
import { recordAIRequest, withRanOnCapture } from '../../ai-request-log'
import { measuredMlx } from '../../llm/measured-mlx'
import { stopOgai, takeMeasuredMlxFrom } from '../../ogai'
import { configureRuntime } from '../../runtime-env'
import { chatCopies } from '../chat-copies'
import { handleRun } from '../engine-run'
import { runWhole } from '../run-whole'

const model = CATALOG.find(({ kind, files }) => kind === 'vision' && files.length === 2)!
const primary = model.files.find(({ role }) => role === 'primary')!.name
const FOLDER = 'Qwen3-1.7B-4bit'
const LITERT = 'small.litertlm'
const PIN = 'mlx-lm-0.32.2'
let root: string
let modelsDir: string
let server: http.Server
let asked: string[]
const real = (['platform', 'arch'] as const).map(
  (name) => [name, Object.getOwnPropertyDescriptor(process, name)!] as const
)

const write = (at: string, says: unknown): void => {
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.writeFileSync(
    at,
    typeof says === 'string' || Buffer.isBuffer(says) ? says : JSON.stringify(says)
  )
}

/** A model folder as MLX saves one. */
function saveMlx(name: string): void {
  const header = '{"__metadata__":{"format":"mlx"}}'
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  write(path.join(modelsDir, name, 'config.json'), {
    model_type: 'qwen3',
    num_hidden_layers: 28,
    hidden_size: 2048,
    intermediate_size: 6144,
    num_attention_heads: 16
  })
  fs.writeFileSync(
    path.join(modelsDir, name, 'model.safetensors'),
    Buffer.concat([length, Buffer.from(header)])
  )
}

beforeEach(async () => {
  takeMeasuredMlxFrom(measuredMlx) // As the app does when it opens.
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
  Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
  vi.spyOn(os, 'release').mockReturnValue('25.0.0')
  vi.stubEnv('FAKE_OS', 'macOS 26')
  asked = []
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-chat-copies-'))
  modelsDir = path.join(root, 'models')
  write(path.join(modelsDir, LITERT), '')
  const engines = path.join(root, 'resources', 'ogai-e')
  write(path.join(root, 'bin', 'litert-server', 'litert-server'), '')
  installOgaiEngines(engines, path.join(root, 'bin'))
  write(path.join(engines, 'resources', 'uv.json'), {
    uv_macos_arm64: { version: '1', url: 'https://127.0.0.1/uv', sha256: 'a'.repeat(64), size: 1 }
  })
  write(path.join(engines, 'resources', 'backend_versions.json'), { mlx: { metal: PIN } })
  configureRuntime({ dataDir: root, modelsDir, resourceDirs: [path.join(root, 'resources')] })
  server = http.createServer((req, res) => {
    void handleRun(req, res, 'test', {
      facts: async () => ({
        platform: 'darwin',
        arch: 'arm64',
        nvidiaDriver: null,
        pack: { offered: false, installed: false },
        onnxCuda: { usable: false, reason: { code: 'no-device' } },
        demoted: {},
        engines: { llm: [{ id: 'llama', backend: 'metal', usable: true }] }
      }),
      handlers: {
        chat: async (inner: http.IncomingMessage, out: http.ServerResponse) => {
          let body = ''
          for await (const chunk of inner) body += String(chunk)
          asked.push((JSON.parse(body) as { model: string }).model)
          await recordAIRequest({ modality: 'text', source: 'test' }, async (log) =>
            log.update({ backend: 'Metal' })
          )
          out.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
        }
      } as unknown as Parameters<typeof handleRun>[3]['handlers'],
      gatewayJson: async () => null,
      chatBackend: () => 'Metal',
      readJson: async (from) => {
        let body = ''
        for await (const chunk of from) body += String(chunk)
        return JSON.parse(body) as Record<string, unknown>
      },
      captureRanOn: withRanOnCapture,
      userPreference: () => 'auto',
      withPreference: (_modality, _preference, fn) => fn(),
      prepareChat: async () => {},
      chatCopies,
      runWhole,
      runOnOgai: async () => {}
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(async () => {
  server.closeAllConnections()
  server.close()
  await stopOgai()
  for (const [name, was] of real) Object.defineProperty(process, name, was)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRuntime({ dataDir: undefined, modelsDir: undefined, resourceDirs: undefined })
  fs.rmSync(root, { recursive: true, force: true })
})

/** MLX as "Add MLX" leaves it. */
function addMlx(): void {
  const store = path.join(root, 'engine', 'cache', 'bin', 'mlx', 'metal')
  write(path.join(store, 'envs', PIN, 'venv', 'bin', 'python'), '')
  write(path.join(store, 'envs', PIN, 'lemonade-ready.json'), { id: PIN })
  write(path.join(store, 'active.json'), { id: PIN, env: PIN })
}

/** The GGUF beside the folder, measured by an earlier version of the app. */
function measuredPair(use: 'mlx' | 'llamacpp'): void {
  for (const { name } of model.files) write(path.join(modelsDir, name), `GGUF${'x'.repeat(1024)}`)
  write(path.join(modelsDir, primary), ggufHeader('Qwen3 1.7B Instruct'))
  write(path.join(root, 'mlx-choices.json'), {
    [`${model.id}|${FOLDER}`]: { gguf: model.id, mlx: FOLDER, use, measured: { at: 1 } }
  })
}

interface Said {
  choices: { message: { content: string } }[]
  ran_on?: unknown
}

const run = async (body: object): Promise<{ status: number; text: string; json: Said }> => {
  const { port } = server.address() as AddressInfo
  const reply = await fetch(`http://127.0.0.1:${port}/v1/run`, {
    method: 'POST',
    body: JSON.stringify({
      type: 'chat',
      input: { messages: [{ role: 'user', content: 'Hello' }] },
      ...body
    })
  })
  const text = await reply.text()
  return {
    status: reply.status,
    text,
    json: (text.startsWith('{') ? JSON.parse(text) : { choices: [] }) as Said
  }
}

it('runs an MLX folder on MLX, asked for by its name alone or with the engine', async () => {
  addMlx()
  saveMlx(FOLDER)
  for (const engine of [undefined, 'mlx', 'lemonade']) {
    const { status, json } = await run({ model: FOLDER, engine })
    expect([status, json.choices[0]?.message.content]).toEqual([200, 'mlx on metal: Hello'])
    expect(json.ran_on).toMatchObject({
      runtime: 'mlx',
      device: 'metal',
      planned: { runtime: 'mlx', device: 'metal' },
      fallback_from: []
    })
  }
  expect(asked).toEqual([])
})

it('puts a LiteRT model on the chip that was asked for, and streams it', async () => {
  const gpu = await run({ model: LITERT })
  expect(gpu.json.choices[0]?.message.content).toBe('litert on gpu: Hello')
  const cpu = await run({ model: LITERT, engine: 'lemonade', device: 'cpu' })
  expect(cpu.json.choices[0]?.message.content).toBe('litert on cpu: Hello')
  expect(cpu.json.ran_on).toMatchObject({ device: 'cpu', fallback_from: [] })
  const { text } = await run({ model: LITERT, stream: true })
  expect(text).toContain('litert on')
  expect(text.trim().endsWith('data: [DONE]')).toBe(true)
  expect(text.match(/ran_on/g)).toHaveLength(1)
})

it("leaves every GGUF to the app's own chat while MLX is not added", async () => {
  saveMlx(FOLDER)
  measuredPair('mlx')
  await run({ model: model.id })
  expect(asked).toEqual([model.id])
})

it('runs the GGUF as MLX where MLX was measured faster, unless llama.cpp is asked for', async () => {
  addMlx()
  saveMlx(FOLDER)
  measuredPair('mlx')
  expect((await run({ model: model.id })).json.ran_on).toMatchObject({ runtime: 'mlx' })
  expect(asked).toEqual([])
  await run({ model: model.id, engine: 'llama.cpp' })
  expect(asked).toEqual([model.id])
})

it("goes to the app's chat with the GGUF when MLX cannot run it, and says why", async () => {
  addMlx()
  saveMlx(FOLDER)
  write(path.join(modelsDir, FOLDER, 'broken'), '')
  measuredPair('mlx')
  for (const name of [model.id, FOLDER]) {
    const { json } = await run({ model: name })
    expect(json.ran_on).toMatchObject({
      runtime: 'llama.cpp',
      fallback_from: [{ runtime: 'mlx', device: 'metal', reason: 'mlx could not load the model' }]
    })
  }
  expect(asked).toEqual([model.id, model.id])
  // Held to MLX, it is refused.
  expect((await run({ model: FOLDER, engine: 'mlx' })).status).toBe(500)
  expect(asked).toHaveLength(2)
})

/** A GGUF file's header, with the sizes of the folder above. */
function ggufHeader(name: string): Buffer {
  const u32 = (value: number): Buffer => Buffer.from(Uint32Array.of(value).buffer)
  const u64 = (value: number): Buffer => Buffer.from(BigUint64Array.of(BigInt(value)).buffer)
  const words = (value: string): Buffer =>
    Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value)])
  const say = (key: string, value: string): Buffer =>
    Buffer.concat([words(key), u32(8), words(value)])
  const count = (key: string, value: number): Buffer =>
    Buffer.concat([words(key), u32(4), u32(value)])
  const values = [
    say('general.architecture', 'qwen3'),
    say('general.name', name),
    count('qwen3.block_count', 28),
    count('qwen3.embedding_length', 2048),
    count('qwen3.feed_forward_length', 6144),
    count('qwen3.attention.head_count', 16)
  ]
  return Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(values.length), ...values])
}
