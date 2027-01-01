import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ENGINE_TYPES,
  isDesktopEngineType,
  type BackendFacts,
  type BackendModality,
  type EngineCandidate,
  type BackendPreference
} from '@offgrid/models'
import { recordAIRequest, withRanOnCapture } from '../../ai-request-log'
import { applyThinkingPayload } from '../../llm/chat-payload'
import { sanitizeChatMessages } from '../chat-messages'
import { FALLBACK_HEADER } from '../early-stream'
import {
  enginesReport,
  handleEngines,
  handleRun,
  type ChatSteps,
  type EngineRunDeps
} from '../engine-run'

/** This Linux box: llama.cpp on CUDA, Vulkan and CPU; ONNX on CPU (the CUDA pack is not installed). */
const linuxBox: BackendFacts = {
  platform: 'linux',
  arch: 'x64',
  nvidiaDriver: '580',
  pack: { offered: true, installed: false },
  onnxCuda: { usable: false, reason: { code: 'needs-pack' } },
  demoted: {},
  engines: {
    llm: [
      { id: 'llama', backend: 'cuda', usable: true },
      { id: 'llama', backend: 'vulkan', usable: true },
      { id: 'llama', backend: 'cpu', usable: true }
    ],
    video: [{ id: 'sd', backend: 'vulkan', usable: true }]
  }
}

/** The handler a type routes to: runs inside the real request log and reports `backend`, as the engines do. */
const engineHandler =
  (backend: string, engine?: string) =>
  async (_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    await recordAIRequest({ modality: 'text', source: 'engine-run test' }, async (log) => {
      log.update({ backend, ...(engine ? { metrics: { engine } } : {}) })
      return { ok: true }
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  }

function deps(over: Partial<EngineRunDeps> = {}): EngineRunDeps {
  const cuda = engineHandler('CUDA')
  return {
    facts: async () => linuxBox,
    handlers: {
      chat: cuda,
      embed: engineHandler('CPU'),
      rerank: engineHandler('CPU'),
      image: cuda,
      stt: cuda,
      tts: engineHandler('CPU (ExecuTorch)', 'executorch')
    },
    // No Pro in these tests: no gateway route answers, as in the free app.
    gatewayJson: async () => null,
    runOnOgai: async ({ type }, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ wholeOnOgai: type }))
    },
    chatBackend: () => 'CUDA',
    prepareChat: async (chat) => {
      sanitizeChatMessages(chat)
      applyThinkingPayload(chat, 'reasoning-strength')
    },
    readJson: async (req) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    },
    captureRanOn: withRanOnCapture,
    userPreference: (_modality: BackendModality): BackendPreference => 'auto',
    withPreference: (_modality, _preference, fn) => fn(),
    ...over
  }
}

let server: http.Server | undefined
afterEach(() => server?.close())

/** A voice handler: synthesises in the request log first, then sends audio bytes, as the speech route does. */
const audioHandler =
  (backend: string, engine: string, takeover?: string) =>
  async (_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    await recordAIRequest({ modality: 'tts', source: 'engine-run test' }, async (log) => {
      log.update({ backend, metrics: { engine, ...(takeover ? { takeover } : {}) } })
      return { ok: true }
    })
    res.writeHead(200, { 'content-type': 'audio/wav' })
    res.end(Buffer.from('RIFF'))
  }

async function call(
  path: string,
  body: unknown,
  d: EngineRunDeps
): Promise<{ status: number; json: Record<string, unknown> }> {
  server = http.createServer((req, res) => {
    if (req.url === '/v1/engines') void handleEngines(res, d)
    else void handleRun(req, res, 'test', d)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    json = { headers: Object.fromEntries(res.headers.entries()) }
  }
  return { status: res.status, json }
}

describe('POST /v1/run', () => {
  it('runs chat on Vulkan on an NVIDIA PC before its speed-up download, and says CUDA waits for it', async () => {
    const beforePack: BackendFacts = {
      platform: 'win32',
      arch: 'x64',
      nvidiaDriver: '596.36',
      pack: { offered: true, installed: false },
      onnxCuda: { usable: false, reason: { code: 'needs-pack' } },
      demoted: {},
      engines: {
        llm: [
          { id: 'llama', backend: 'vulkan', usable: true },
          { id: 'llama-cpu', backend: 'cpu', usable: true }
        ]
      }
    }
    const { status, json } = await call(
      '/v1/run',
      { type: 'chat', input: { messages: [] } },
      deps({
        facts: async () => beforePack,
        handlers: { ...deps().handlers, chat: engineHandler('Vulkan') },
        chatBackend: () => 'Vulkan'
      })
    )
    expect(status).toBe(200)
    expect(json.ran_on).toMatchObject({
      runtime: 'llama.cpp',
      device: 'vulkan',
      fallback_from: [
        { runtime: 'llama.cpp', device: 'cuda', reason: 'Needs the NVIDIA speed-up download' }
      ]
    })
  })

  it('runs chat on the planned device and says where it ran', async () => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'chat', input: { messages: [] } },
      deps()
    )
    expect(status).toBe(200)
    expect(json.ran_on).toMatchObject({ runtime: 'llama.cpp', device: 'cuda', fallback_from: [] })
  })

  it('names the model that answered when it is not the one asked for', async () => {
    const answered = deps()
    const chat = answered.handlers.chat
    const other = deps({
      handlers: {
        ...answered.handlers,
        chat: (req, res, rid) => {
          res.setHeader(FALLBACK_HEADER, encodeURI('unsloth/Qwen3.5-0.8B-GGUF'))
          return chat(req, res, rid)
        }
      }
    })
    const body = { type: 'chat', model: 'a-model-nobody-has', input: { messages: [] } }
    expect((await call('/v1/run', body, other)).json.ran_on).toMatchObject({
      model: 'unsloth/Qwen3.5-0.8B-GGUF'
    })
    server?.close()
    expect((await call('/v1/run', body, answered)).json.ran_on).not.toHaveProperty('model')
  })

  it('says how much of a chat each chip did, for this request only', async () => {
    const chat = { type: 'chat', input: { messages: [] } }
    const counts = (...list: (ChatSteps | undefined)[]): EngineRunDeps =>
      deps({ chatSteps: async () => list.shift() })
    const shared = counts(
      { engine: 1, steps: { CUDA0: 100, CPU: 10 } },
      { engine: 1, steps: { CUDA0: 400, CPU: 90 } }
    )
    expect((await call('/v1/run', chat, shared)).json.ran_on).toMatchObject({
      device: 'cuda',
      ops: { CUDA0: 300, CPU: 80 }
    })
    server?.close()
    // Another model was loaded meanwhile: its engine's count is its own.
    const reloaded = counts(
      { engine: 1, steps: { CUDA0: 100 } },
      { engine: 2, steps: { CUDA0: 140, CPU: 5 } }
    )
    expect((await call('/v1/run', chat, reloaded)).json.ran_on).toMatchObject({
      ops: { CUDA0: 140, CPU: 5 }
    })
    server?.close()
    const silent = counts(undefined, undefined)
    expect((await call('/v1/run', chat, silent)).json.ran_on).not.toHaveProperty('ops')
  })

  it('ends a streamed chat with what ran, just before the closing line', async () => {
    const word = 'data: {"choices":[{"delta":{"content":"It ends with data: [DONE]"}}]}\n\n'
    const list: ChatSteps[] = [
      { engine: 1, steps: { CUDA0: 100 } },
      { engine: 1, steps: { CUDA0: 400, CPU: 80 } }
    ]
    // The engine's last word and the closing line can come together or apart.
    for (const parts of [[word, 'data: [DONE]\n\n'], [`${word}data: [DONE]\n\n`]]) {
      const counts = [...list]
      const d = deps({ chatSteps: async () => counts.shift() })
      d.handlers.chat = async (_req, res) => {
        await recordAIRequest({ modality: 'text', source: 'engine-run test' }, async (log) => {
          log.update({ backend: 'CUDA' })
          return { ok: true }
        })
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const part of parts) res.write(part)
        res.end()
      }
      server = http.createServer((req, res) => void handleRun(req, res, 'test', d))
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      const res = await fetch(`http://127.0.0.1:${port}/v1/run`, {
        method: 'POST',
        body: JSON.stringify({ type: 'chat', stream: true, input: { messages: [], stream: true } })
      })
      const frames = (await res.text()).trim().split('\n\n')
      expect(frames).toHaveLength(3)
      expect(`${frames[0]}\n\n`).toBe(word)
      expect(JSON.parse(frames[1]!.slice('data: '.length))).toMatchObject({
        choices: [],
        ran_on: { device: 'cuda', ops: { CUDA0: 300, CPU: 80 } }
      })
      expect(frames[2]).toBe('data: [DONE]')
      server.close()
    }
  })

  it('names the move when another engine took the work', async () => {
    const { json } = await call('/v1/run', { type: 'tts', input: { input: 'hi' } }, deps())
    const ranOn = json.ran_on as { runtime: string; fallback_from: { runtime: string }[] }
    expect(ranOn.runtime).toBe('executorch')
    expect(ranOn.fallback_from[0]?.runtime).toBe('onnxruntime')
  })

  it('refuses a pin the machine cannot meet, with what it ruled out', async () => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'tts', device: 'cuda', input: {} },
      deps()
    )
    expect(status).toBe(422)
    const error = json.error as { rejected: unknown[]; message: string }
    expect(Array.isArray(error.rejected)).toBe(true)
    expect(error.message).toMatch(
      /^This computer can't say this out loud on cuda\. .*[Tt]ry again\.$/
    )
  })

  it('refuses a CPU pin while the chat model is loaded on CUDA, never swaps silently', async () => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'chat', device: 'cpu', input: {} },
      deps()
    )
    expect(status).toBe(409)
    expect((json.error as { type: string }).type).toBe('engine_pin_not_met')
  })

  it.each([
    ['answers', 'Vulkan', 200],
    ['refuses', 'CPU', 409]
  ])(
    '%s a chat that names only the engine when the model is loaded on %s',
    async (_what, loaded, want) => {
      const { status } = await call(
        '/v1/run',
        { type: 'chat', engine: 'llama.cpp', input: {} },
        deps({ chatBackend: () => loaded })
      )
      expect(status).toBe(want)
    }
  )

  it('names an earlier engine that did not start, even when the next one uses the same card', async () => {
    const chat = async (_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
      await recordAIRequest({ modality: 'text', source: 'engine-run test' }, async (log) => {
        log.update({ backend: 'CUDA', metrics: { takeover: 'The first engine did not start.' } })
        return { ok: true }
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    }
    const d = deps({ handlers: { ...deps().handlers, chat } })
    const { json } = await call('/v1/run', { type: 'chat', input: { messages: [] } }, d)
    expect(json.ran_on).toMatchObject({
      runtime: 'llama.cpp',
      device: 'cuda',
      fallback_from: [
        { runtime: 'llama.cpp', device: 'cuda', reason: 'The first engine did not start.' }
      ]
    })
    // A pin on llama.cpp and this card is still met.
    server?.close()
    const pinned = await call(
      '/v1/run',
      { type: 'chat', engine: 'llama.cpp', device: 'cuda', input: { messages: [] } },
      d
    )
    expect(pinned.status).toBe(200)
  })

  it('has an engine for every type, and rejects an unknown one', async () => {
    // The ones without a path of the app's own are done whole by OGAI-E.
    const whole = ENGINE_TYPES.filter((type) => !isDesktopEngineType(type))
    expect(whole).toEqual(['label', 'ocr'])
    for (const type of whole) {
      const reply = await call('/v1/run', { type, input: {} }, deps())
      expect(reply).toEqual({ status: 200, json: { wholeOnOgai: type } })
      server?.close()
    }
    expect((await call('/v1/run', { type: 'nonsense', input: {} }, deps())).status).toBe(400)
  })

  it("lets the person's backend setting lead an unpinned request", async () => {
    const { json } = await call(
      '/v1/run',
      { type: 'chat', input: {} },
      deps({
        userPreference: () => 'vulkan',
        chatBackend: () => 'Vulkan',
        handlers: { ...deps().handlers, chat: engineHandler('Vulkan') }
      })
    )
    expect(json.ran_on).toMatchObject({
      device: 'vulkan',
      planned: { device: 'vulkan' },
      fallback_from: []
    })
  })
})

describe('POST /v1/run, device "npu" on an Intel laptop', () => {
  /** A Lunar Lake laptop: the OpenVINO build on the NPU, the Vulkan build on the Arc GPU, and the CPU build. */
  const lunarLake = (npu: Pick<EngineCandidate, 'usable' | 'reason'>): BackendFacts => ({
    platform: 'win32',
    arch: 'x64',
    nvidiaDriver: null,
    pack: { offered: false, installed: false },
    onnxCuda: { usable: false, reason: { code: 'no-device' } },
    demoted: {},
    engines: {
      llm: [
        { id: 'llama-openvino', backend: 'intel-npu', ...npu },
        { id: 'llama', backend: 'vulkan', usable: true },
        { id: 'llama-cpu', backend: 'cpu', usable: true }
      ]
    }
  })
  const chat = { type: 'chat', device: 'npu', input: { messages: [] } }
  /** Chat asked for the NPU and OGAI-E loaded it on the Arc GPU instead, for this reason. */
  const movedOff =
    (takeover: string) =>
    async (_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
      await recordAIRequest({ modality: 'text', source: 'engine-run test' }, async (log) => {
        log.update({ backend: 'Vulkan', metrics: { takeover } })
        return { ok: true }
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    }

  it('runs on the NPU when it can', async () => {
    const preferences: BackendPreference[] = []
    const { status, json } = await call(
      '/v1/run',
      chat,
      deps({
        facts: async () => lunarLake({ usable: true }),
        chatBackend: () => 'Intel NPU',
        handlers: { ...deps().handlers, chat: engineHandler('Intel NPU') },
        withPreference: (_modality, preference, fn) => {
          preferences.push(preference)
          return fn()
        }
      })
    )
    expect(status).toBe(200)
    expect(preferences).toEqual(['intel-npu'])
    expect(json.ran_on).toMatchObject({
      runtime: 'llama.cpp',
      device: 'intel-npu',
      fallback_from: []
    })
  })

  it('runs on the Arc GPU when the NPU driver is too old, and says so', async () => {
    const { status, json } = await call(
      '/v1/run',
      chat,
      deps({
        facts: async () =>
          lunarLake({
            usable: false,
            reason: {
              code: 'driver-too-old',
              have: '32.0.100.4023',
              need: '32.0.100.5540',
              driver: 'Intel NPU'
            }
          }),
        chatBackend: () => 'Vulkan',
        handlers: { ...deps().handlers, chat: engineHandler('Vulkan') }
      })
    )
    expect(status).toBe(200)
    expect(json.ran_on).toMatchObject({
      runtime: 'llama.cpp',
      device: 'vulkan',
      fallback_from: [
        {
          runtime: 'llama.cpp',
          device: 'intel-npu',
          reason: 'Needs Intel NPU driver 32.0.100.5540 or newer (you have 32.0.100.4023)'
        }
      ]
    })
  })

  it('answers on the Arc GPU while the NPU compiles the model, and says so', async () => {
    const preferences: BackendPreference[] = []
    const { status, json } = await call(
      '/v1/run',
      { ...chat, model: 'unsloth/Qwen3.5-2B-GGUF' },
      deps({
        facts: async () => lunarLake({ usable: true }),
        chatBackend: () => 'Vulkan',
        handlers: { ...deps().handlers, chat: movedOff('compiling (first use, ~8 min)') },
        withPreference: (_modality, preference, fn) => {
          preferences.push(preference)
          return fn()
        }
      })
    )
    expect(status).toBe(200)
    expect(preferences).toEqual(['intel-npu'])
    expect(json.ran_on).toMatchObject({
      runtime: 'llama.cpp',
      device: 'vulkan',
      fallback_from: [
        { runtime: 'llama.cpp', device: 'intel-npu', reason: 'compiling (first use, ~8 min)' }
      ]
    })
  })

  it('streams on the Arc GPU while the NPU compiles, and the stream says why', async () => {
    const d = deps({
      facts: async () => lunarLake({ usable: true }),
      chatBackend: () => 'Vulkan',
      chatSteps: async () => undefined
    })
    d.handlers.chat = async (_req, res) => {
      await recordAIRequest({ modality: 'text', source: 'engine-run test' }, async (log) => {
        log.update({
          backend: 'Vulkan',
          metrics: { takeover: 'compiling (first use, ~8 min)' }
        })
        return { ok: true }
      })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"Paris"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    server = http.createServer((req, res) => void handleRun(req, res, 'test', d))
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${port}/v1/run`, {
      method: 'POST',
      body: JSON.stringify({ ...chat, stream: true, input: { messages: [], stream: true } })
    })
    expect(res.headers.get('x-ogai-ran-device')).toBe('vulkan')
    expect(res.headers.get('x-ogai-fallback-from')).toBe('llama.cpp/intel-npu')
    expect(res.headers.get('x-ogai-fallback-reason')).toBe('compiling (first use, ~8 min)')
    const frames = (await res.text()).trim().split('\n\n')
    const ranOn = frames
      .filter((frame) => frame.startsWith('data: {'))
      .map((frame) => JSON.parse(frame.slice('data: '.length)) as { ran_on?: unknown })
      .find((frame) => frame.ran_on)?.ran_on
    expect(ranOn).toMatchObject({
      device: 'vulkan',
      fallback_from: [{ device: 'intel-npu', reason: 'compiling (first use, ~8 min)' }]
    })
  })

  it('runs on the Arc GPU with no device named', async () => {
    const { json } = await call(
      '/v1/run',
      { type: 'chat', input: { messages: [] } },
      deps({
        facts: async () => lunarLake({ usable: true }),
        chatBackend: () => 'Vulkan',
        handlers: { ...deps().handlers, chat: engineHandler('Vulkan') }
      })
    )
    expect(json.ran_on).toMatchObject({
      device: 'vulkan',
      planned: { device: 'vulkan' },
      fallback_from: []
    })
  })
})

/**
 * The Pro video API at the gateway-route boundary: POST answers with a queued job at once; the job then
 * renders inside the real request log (reporting its backend) and GET reports it finished.
 */
function videoApi(backend: string): EngineRunDeps['gatewayJson'] {
  const jobs = new Map<string, { status: string }>()
  return async (method, url) => {
    if (method === 'POST' && url === '/v1/videos') {
      const job = { status: 'queued' }
      const id = `video_${jobs.size + 1}`
      jobs.set(id, job)
      void recordAIRequest({ modality: 'video', source: 'engine-run test' }, async (log) => {
        await new Promise((resolve) => setTimeout(resolve, 1_200))
        log.update({ backend })
        job.status = 'completed'
        return { ok: true }
      })
      return { status: 200, body: { id, object: 'video', ...job } }
    }
    const job = jobs.get(url.split('/').pop() ?? '')
    return job ? { status: 200, body: { id: url.split('/').pop(), object: 'video', ...job } } : null
  }
}

describe('POST /v1/run, video jobs', () => {
  it('waits for the job and reports where the finished job ran', async () => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'video', input: { prompt: 'a paper boat on a pond' } },
      deps({ gatewayJson: videoApi('Vulkan') })
    )
    expect(status).toBe(200)
    expect(json.status).toBe('completed')
    // This box has an NVIDIA driver but no speed-up download yet, so the reply says CUDA waits for it.
    expect(json.ran_on).toMatchObject({
      runtime: 'sd.cpp',
      device: 'vulkan',
      fallback_from: [
        { runtime: 'sd.cpp', device: 'cuda', reason: 'Needs the NVIDIA speed-up download' }
      ]
    })
  })

  it('says video needs Pro when no video route answers', async () => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'video', input: { prompt: 'x' } },
      deps()
    )
    expect(status).toBe(402)
    expect((json.error as { type: string }).type).toBe('pro_required')
  })
})

describe('POST /v1/run, audio replies', () => {
  const voiceFell = (): EngineRunDeps =>
    deps({ handlers: { ...deps().handlers, tts: audioHandler('CPU (ExecuTorch)', 'executorch') } })

  it('says on the headers which engine made the audio, and the move', async () => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'tts', input: { input: 'hi' } },
      voiceFell()
    )
    expect(status).toBe(200)
    expect(json.headers).toMatchObject({
      'x-ogai-ran-runtime': 'executorch',
      'x-ogai-fallback-from': 'onnxruntime/cpu'
    })
  })

  it('says on the headers why the audio moved', async () => {
    const reason = 'downloading: the voice for this chip is not on disk yet'
    const { json } = await call(
      '/v1/run',
      { type: 'tts', input: { input: 'hi' } },
      deps({
        handlers: {
          ...deps().handlers,
          tts: audioHandler('CPU (ExecuTorch)', 'executorch', reason)
        }
      })
    )
    expect(json.headers).toMatchObject({
      'x-ogai-fallback-from': 'onnxruntime/cpu',
      'x-ogai-fallback-reason': reason
    })
  })

  // DirectML does not start on a PC with no graphics card, so ONNX Runtime itself moves on to WebGPU.
  const onWebGpu = (): EngineRunDeps =>
    deps({ handlers: { ...deps().handlers, tts: audioHandler('webgpu', 'onnxruntime') } })

  it('lets an engine named without a device use its next device, and says so', async () => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'tts', engine: 'onnxruntime', input: { input: 'hi' } },
      onWebGpu()
    )
    expect(status).toBe(200)
    expect(json.headers).toMatchObject({
      'x-ogai-ran-runtime': 'onnxruntime',
      'x-ogai-ran-device': 'webgpu',
      'x-ogai-fallback-from': 'onnxruntime/cpu'
    })
  })

  it.each([
    ['the device is named too', { device: 'cpu' }],
    ['fallbacks are switched off', { provider: { allow_fallbacks: false } }]
  ])('refuses that move when %s', async (_when, asked) => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'tts', engine: 'onnxruntime', ...asked, input: { input: 'hi' } },
      onWebGpu()
    )
    expect(status).toBe(409)
    expect((json.error as { type: string }).type).toBe('engine_pin_not_met')
  })

  it('refuses audio from another engine when the request pinned ONNX', async () => {
    const { status, json } = await call(
      '/v1/run',
      { type: 'tts', engine: 'onnxruntime', input: { input: 'hi' } },
      voiceFell()
    )
    expect(status).toBe(409)
    expect((json.error as { type: string }).type).toBe('engine_pin_not_met')
  })
})

describe('GET /v1/engines', () => {
  it('lists usable engines and keeps the unusable ones with their reason', async () => {
    const { status, json } = await call('/v1/engines', undefined, deps())
    expect(status).toBe(200)
    expect(json.unavailable).toContainEqual(
      expect.objectContaining({ runtime: 'onnxruntime', device: 'cuda' })
    )
  })
})

describe('Settings > Engines report', () => {
  it('is the same report GET /v1/engines serves', async () => {
    const res = {
      status: 0,
      body: '',
      writeHead(status: number) {
        this.status = status
      },
      end(body: string) {
        this.body = body
      }
    }
    await handleEngines(res as unknown as http.ServerResponse, deps())
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual(await enginesReport(deps()))
  })
})

describe('engine "lemonade", as earlier versions of the API called the engines', () => {
  const embed = { type: 'embed', engine: 'lemonade', input: { input: ['harbour'] } }
  const on = (backend: string): EngineRunDeps =>
    deps({ handlers: { ...deps().handlers, chat: engineHandler(backend) } })

  it("is the type's own engine now", async () => {
    expect((await call('/v1/run', embed, deps())).status).toBe(200)
  })

  it('still holds the work to a graphics chip, and refuses what drops to the processor', async () => {
    const chat = { type: 'chat', engine: 'lemonade', input: { messages: [] } }
    expect((await call('/v1/run', chat, on('Vulkan'))).status).toBe(200)
    server?.close()
    expect((await call('/v1/run', chat, on('CPU'))).status).toBe(409)
  })
})
