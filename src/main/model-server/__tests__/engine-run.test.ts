import { kokoroCoreInput } from '../../tts'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ENGINE_TYPES,
  isDesktopEngineType,
  type BackendFacts,
  type BackendModality,
  type EngineCandidate,
  type BackendPreference
} from '@offgrid/models'
import { recordAIRequest, setAIRequestSink, withRanOnCapture } from '../../ai-request-log'
import { applyThinkingPayload } from '../../llm/chat-payload'
import type { AIRequestRecord } from '../../../shared/ai-request-log'
import { sanitizeChatMessages } from '../chat-messages'
import { FALLBACK_HEADER } from '../early-stream'
import {
  enginesReport,
  handleEngines,
  handleRun,
  handleRunVideo,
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
    chatBackend: () => 'CUDA',
    prepareChat: async (chat) => {
      sanitizeChatMessages(chat)
      applyThinkingPayload(chat, 'reasoning-strength')
    },
    speechInput: kokoroCoreInput,
    fetchImage: async () => {
      throw new Error('no picture here')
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
    expect(Array.isArray((json.error as { rejected: unknown[] }).rejected)).toBe(true)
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
    expect(ENGINE_TYPES.filter((type) => !isDesktopEngineType(type))).toEqual([])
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
    const asked: string[] = []
    const { status, json } = await call(
      '/v1/run',
      { ...chat, model: 'unsloth/Qwen3.5-2B-GGUF' },
      deps({
        facts: async () => lunarLake({ usable: true }),
        chatBackend: () => 'Vulkan',
        handlers: { ...deps().handlers, chat: engineHandler('Vulkan') },
        npuWait: async (model) => {
          asked.push(model)
          return 'compiling (first use, ~8 min)'
        },
        withPreference: (_modality, preference, fn) => {
          preferences.push(preference)
          return fn()
        }
      })
    )
    expect(status).toBe(200)
    expect(asked).toEqual(['unsloth/Qwen3.5-2B-GGUF'])
    expect(preferences).toEqual(['vulkan'])
    expect(json.ran_on).toMatchObject({
      runtime: 'llama.cpp',
      device: 'vulkan',
      fallback_from: [
        { runtime: 'llama.cpp', device: 'intel-npu', reason: 'compiling (first use, ~8 min)' }
      ]
    })
  })

  it('runs on the NPU once its compile is ready', async () => {
    const preferences: BackendPreference[] = []
    const { json } = await call(
      '/v1/run',
      chat,
      deps({
        facts: async () => lunarLake({ usable: true }),
        chatBackend: () => 'Intel NPU',
        handlers: { ...deps().handlers, chat: engineHandler('Intel NPU') },
        npuWait: async () => undefined,
        withPreference: (_modality, preference, fn) => {
          preferences.push(preference)
          return fn()
        }
      })
    )
    expect(preferences).toEqual(['intel-npu'])
    expect(json.ran_on).toMatchObject({ device: 'intel-npu', fallback_from: [] })
  })

  it('answers on the Arc GPU when the NPU compile failed, with the reason', async () => {
    const { json } = await call(
      '/v1/run',
      chat,
      deps({
        facts: async () => lunarLake({ usable: true }),
        chatBackend: () => 'Vulkan',
        handlers: { ...deps().handlers, chat: engineHandler('Vulkan') },
        npuWait: async () => 'NPU compile failed: out of memory'
      })
    )
    expect(json.ran_on).toMatchObject({
      device: 'vulkan',
      fallback_from: [{ device: 'intel-npu', reason: 'NPU compile failed: out of memory' }]
    })
  })

  it('streams on the Arc GPU while the NPU compiles, and the stream says why', async () => {
    const d = deps({
      facts: async () => lunarLake({ usable: true }),
      chatBackend: () => 'Vulkan',
      chatSteps: async () => undefined,
      npuWait: async () => 'compiling (first use, ~8 min)'
    })
    d.handlers.chat = async (_req, res) => {
      await recordAIRequest({ modality: 'text', source: 'engine-run test' }, async (log) => {
        log.update({ backend: 'Vulkan' })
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

  it('asks about the NPU compile only for a chat that named the NPU', async () => {
    const asked: string[] = []
    await call(
      '/v1/run',
      { type: 'chat', input: { messages: [] } },
      deps({
        facts: async () => lunarLake({ usable: true }),
        chatBackend: () => 'Vulkan',
        handlers: { ...deps().handlers, chat: engineHandler('Vulkan') },
        npuWait: async (model) => {
          asked.push(model)
          return 'compiling (first use, ~8 min)'
        }
      })
    )
    expect(asked).toEqual([])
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

/** A Lemonade with Vulkan engines, speaking its real routes: requests are kept so a test can read them. */
/** Our Lemonade is locked: every call needs its key. */
const LOCK = 'lemonade-key'

async function lemonade(
  ranOn?: { device: string; ops?: Record<string, number> },
  chip = 'vulkan',
  broken = false
): Promise<{
  url: string
  seen: { url: string; type: string; body: string }[]
  firstWordRead: () => unknown
  close: () => void
}> {
  const seen: { url: string; type: string; body: string }[] = []
  let polls = 0
  let firstWordRead = (): unknown => undefined
  const installed = { backends: { [chip]: { state: 'installed' } } }
  const host = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    if (req.headers.authorization !== `Bearer ${LOCK}`) {
      res.writeHead(401).end()
      return
    }
    const url = req.url ?? ''
    if (req.method === 'POST')
      seen.push({
        url,
        type: String(req.headers['content-type']),
        body: Buffer.concat(chunks).toString('utf8')
      })
    const loaded = ['llamacpp', 'sd-cpp', 'whispercpp'].map((recipe) => ({
      model_name: recipe,
      recipe,
      recipe_options: { [`${recipe}_backend`]: chip },
      ...(ranOn ? { ran_on: ranOn } : {})
    }))
    if (broken && req.method === 'POST') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'model failed to load' } }))
      return
    }
    if (url === '/api/v1/videos/job-1/content') {
      res.writeHead(200, { 'content-type': 'video/webm' })
      res.end('CLIP')
      return
    }
    if (url === '/api/v1/audio/speech') {
      res.writeHead(200, { 'content-type': 'audio/wav' })
      res.end('RIFF')
      return
    }
    if (url === '/api/v1/chat/completions') {
      // Live: the second word is sent only after the client has read the first.
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: one\n\n')
      firstWordRead = () => res.end('data: two\n\n')
      return
    }
    const replies: Record<string, unknown> = {
      '/api/v1/system-info': {
        recipes: { llamacpp: installed, 'sd-cpp': installed, whispercpp: installed }
      },
      '/internal/config': {},
      '/api/v1/health': { all_models_loaded: loaded },
      '/api/v1/embeddings': { data: [{ embedding: [1, 0] }] },
      '/api/v1/rerank': {
        results: [
          { index: 1, relevance_score: 4 },
          { index: 0, relevance_score: -3 }
        ]
      },
      '/api/v1/images/generations': { data: [{ b64_json: 'AA==' }] },
      '/api/v1/audio/transcriptions': {
        text: 'hello',
        language: 'en',
        segments: [{ start: 0, end: 1, text: 'hello' }]
      },
      '/api/v1/videos': { id: 'job-1', status: 'queued' },
      '/api/v1/videos/job-1': { id: 'job-1', status: polls++ < 4 ? 'running' : 'completed' }
    }
    res.writeHead(url in replies ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify(replies[url] ?? {}))
  })
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(host.address() as AddressInfo).port}`,
    seen,
    firstWordRead: () => firstWordRead(),
    close: () => host.close()
  }
}

describe('an engine that runs on more than one chip', () => {
  it('is put on the chip the request asked for, and says so', async () => {
    let chip = 'gpu'
    const host = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      if (req.url === '/api/v1/load')
        chip = JSON.parse(Buffer.concat(chunks).toString()).litert_backend
      const installed = { state: 'installed' }
      const replies: Record<string, unknown> = {
        '/api/v1/system-info': {
          recipes: { litert: { backends: { gpu: installed, cpu: installed } } }
        },
        '/api/v1/health': {
          all_models_loaded: [
            { model_name: 'm.litertlm', recipe: 'litert', ran_on: { device: `LiteRT-${chip}` } }
          ]
        },
        '/api/v1/chat/completions': { choices: [{ message: { content: 'Paris' } }] }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(replies[req.url ?? ''] ?? {}))
    })
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}`
    const lemonade = { url, ours: { 'm.litertlm': '' }, recipes: { 'm.litertlm': 'litert' } }
    const on = async (device: string): Promise<unknown> => {
      const input = { messages: [{ role: 'user', content: 'Capital of France?' }] }
      const body = { type: 'chat', model: 'm.litertlm', engine: 'lemonade', device, input }
      return (await call('/v1/run', body, deps({ lemonade }))).json.ran_on
    }
    try {
      expect(await on('cpu')).toMatchObject({ device: 'cpu', fallback_from: [] })
      expect(await on('webgpu')).toMatchObject({ device: 'webgpu', fallback_from: [] })
    } finally {
      host.close()
    }
  })
})

describe('an MLX model, served by Lemonade', () => {
  it('is asked for as engine "mlx" and says MLX did the work', async () => {
    const installed = { state: 'installed' }
    const host = http.createServer(async (req, res) => {
      for await (const _ of req) void _
      const replies: Record<string, unknown> = {
        '/api/v1/system-info': {
          'OS Version': 'macOS 26.5',
          recipes: { mlx: { backends: { metal: installed } } }
        },
        '/api/v1/health': {
          all_models_loaded: [{ model_name: 'q-mlx', recipe: 'mlx', ran_on: { device: 'Metal' } }]
        },
        '/api/v1/chat/completions': { choices: [{ message: { content: '391' } }] }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(replies[req.url ?? ''] ?? {}))
    })
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}`
    const lemonade = { url, ours: { 'q-mlx': '' }, recipes: { 'q-mlx': 'mlx' } }
    const input = { messages: [{ role: 'user', content: '17 x 23?' }] }
    try {
      const { status, json } = await call(
        '/v1/run',
        { type: 'chat', model: 'q-mlx', engine: 'mlx', input },
        deps({ lemonade })
      )
      expect(status).toBe(200)
      expect(json.ran_on).toMatchObject({
        runtime: 'mlx',
        device: 'metal',
        planned: { runtime: 'mlx', device: 'metal' },
        fallback_from: []
      })
    } finally {
      host.close()
    }
  })
})

describe('a chat model installed both as a GGUF and as an MLX folder', () => {
  const choice = (use: 'mlx' | 'llamacpp') => (model: string) =>
    model === 'qwen3-4b' || model === 'Qwen3-4B-4bit'
      ? { gguf: 'qwen3-4b', mlx: 'Qwen3-4B-4bit', use }
      : undefined
  const ask = async (
    model: string,
    over: Partial<EngineRunDeps>,
    mlxFails = false
  ): Promise<{ json: Record<string, unknown>; ranModel?: string }> => {
    const host = http.createServer(async (req, res) => {
      for await (const _ of req) void _
      if (req.url === '/api/v1/chat/completions' && mlxFails) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'MLX could not load the model' } }))
        return
      }
      const replies: Record<string, unknown> = {
        '/api/v1/system-info': {
          'OS Version': 'macOS 26.5',
          recipes: { mlx: { backends: { metal: { state: 'installed' } } } }
        },
        '/api/v1/health': {
          all_models_loaded: [
            { model_name: 'Qwen3-4B-4bit', recipe: 'mlx', ran_on: { device: 'Metal' } }
          ]
        },
        '/api/v1/chat/completions': { choices: [{ message: { content: 'Paris' } }] }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(replies[req.url ?? ''] ?? {}))
    })
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}`
    const lemonade = { url, ours: { 'Qwen3-4B-4bit': '' }, recipes: { 'Qwen3-4B-4bit': 'mlx' } }
    let ranModel: string | undefined
    const chat = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      ranModel = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string }).model
      await engineHandler('CUDA')(req, res)
    }
    const input = { messages: [{ role: 'user', content: 'Capital of France?' }] }
    try {
      const base = deps({ lemonade, ...over })
      const { json } = await call(
        '/v1/run',
        { type: 'chat', model, input },
        { ...base, handlers: { ...base.handlers, chat } }
      )
      return { json, ranModel }
    } finally {
      host.close()
    }
  }

  it('runs on MLX once MLX was measured faster with the same answers, and says so', async () => {
    const { json, ranModel } = await ask('qwen3-4b', { mlxChoice: choice('mlx') })
    expect(ranModel).toBeUndefined()
    expect(json.ran_on).toMatchObject({ runtime: 'mlx', device: 'metal', fallback_from: [] })
  })

  it("stays on the app's llama.cpp where MLX lost or is not measured yet", async () => {
    const { json, ranModel } = await ask('qwen3-4b', { mlxChoice: choice('llamacpp') })
    expect(ranModel).toBe('qwen3-4b')
    expect(json.ran_on).toMatchObject({ runtime: 'llama.cpp' })
  })

  it('falls back to llama.cpp on the GGUF when MLX cannot run it, and names MLX as the engine that failed', async () => {
    const { json, ranModel } = await ask('qwen3-4b', { mlxChoice: choice('mlx') }, true)
    expect(ranModel).toBe('qwen3-4b')
    expect(json.ran_on).toMatchObject({
      runtime: 'llama.cpp',
      fallback_from: [
        expect.objectContaining({
          runtime: 'mlx',
          reason: expect.stringContaining('MLX could not load')
        })
      ]
    })
  })

  it('sends a request naming the MLX folder to MLX without asking for the engine', async () => {
    const { json } = await ask('Qwen3-4B-4bit', {})
    expect(json.ran_on).toMatchObject({ runtime: 'mlx', device: 'metal' })
  })

  it('runs the GGUF, even for a request naming the MLX folder, once MLX has failed on the model', async () => {
    const failed = (model: string): ReturnType<NonNullable<EngineRunDeps['mlxChoice']>> =>
      model === 'qwen3-4b' || model === 'Qwen3-4B-4bit'
        ? {
            gguf: 'qwen3-4b',
            mlx: 'Qwen3-4B-4bit',
            use: 'llamacpp' as const,
            failed: { reason: 'mlx-lm 0.32.2 has no qwen3', at: 1 }
          }
        : undefined
    const { json, ranModel } = await ask('Qwen3-4B-4bit', { mlxChoice: failed })
    expect(ranModel).toBe('qwen3-4b')
    expect(json.ran_on).toMatchObject({ runtime: 'llama.cpp' })
  })

  it('asks for the pair to be measured after a reply, only while nothing is known of it', async () => {
    const replied: string[] = []
    await ask('qwen3-4b', { mlxChoice: choice('llamacpp'), mlxReplied: (m) => replied.push(m) })
    expect(replied).toEqual(['qwen3-4b'])
    const measured = (model: string): ReturnType<NonNullable<EngineRunDeps['mlxChoice']>> => {
      const known = choice('llamacpp')(model)
      return known && { ...known, measured: { mlx: run, llamacpp: run, at: 1 } }
    }
    const run = { right: [true], turnSeconds: 1, replyTokens: 200 }
    await ask('qwen3-4b', { mlxChoice: measured, mlxReplied: (m) => replied.push(m) })
    expect(replied).toEqual(['qwen3-4b'])
  })
})

describe('our own API leads where it is measured as good', () => {
  const embed = { type: 'embed', model: 'llamacpp', input: { input: ['harbour'] } }
  const ask = async (
    body: Record<string, unknown>,
    { chip = 'cuda', broken = false, ours = true } = {}
  ): Promise<{ status: number; json: Record<string, unknown>; asked: number }> => {
    const host = await lemonade(undefined, chip, broken)
    try {
      const reply = await call(
        '/v1/run',
        body,
        deps({
          lemonade: {
            url: host.url,
            key: LOCK,
            ...(ours
              ? {
                  ours: { llamacpp: '', 'sd-cpp': '', onnx: '' },
                  recipes: { llamacpp: 'llamacpp', 'sd-cpp': 'sd-cpp', onnx: 'onnxruntime' }
                }
              : {})
          }
        })
      )
      return { ...reply, asked: host.seen.length }
    } finally {
      host.close()
    }
  }

  it('does an unpinned request on NVIDIA', async () => {
    const { json } = await ask(embed)
    expect(json.ran_on).toMatchObject({ runtime: 'lemonade', device: 'cuda', fallback_from: [] })
  })

  it('re-ranks through the API, and says which chip did it', async () => {
    const input = { query: 'q', documents: ['a', 'b'] }
    const { json, asked } = await ask({ type: 'rerank', model: 'llamacpp', input })
    expect(asked).toBe(1)
    expect(json.results).toHaveLength(2)
    expect(json.ran_on).toMatchObject({ runtime: 'lemonade', device: 'cuda', fallback_from: [] })
  })

  it("leaves a model that only ONNX runs with the app's own engine", async () => {
    const { json, asked } = await ask({ ...embed, model: 'onnx' })
    expect(asked).toBe(0)
    // This box has no speed-up download yet: the reply names the CUDA build it waits for, and no move.
    expect(json.ran_on).toMatchObject({
      runtime: 'onnxruntime',
      fallback_from: [
        { runtime: 'onnxruntime', device: 'cuda', reason: 'Needs the NVIDIA speed-up download' }
      ]
    })
  })

  it("hands over to the app's engine when it fails, and the reply says so", async () => {
    const { status, json, asked } = await ask(embed, { broken: true })
    expect(status).toBe(200)
    expect(asked).toBe(1)
    expect(json.ok).toBe(true)
    expect(json.ran_on).toMatchObject({
      device: 'cpu',
      planned: { runtime: 'lemonade', device: 'cuda' },
      fallback_from: [
        {
          runtime: 'lemonade',
          device: 'cuda',
          reason: 'model failed to load'
        }
      ]
    })
  })

  describe('while it is not running', () => {
    const lemonadeDown = { device: 'cuda', models: ['llamacpp'], reason: 'It did not start.' }
    const down = async (body: object): Promise<unknown> =>
      (await call('/v1/run', { ...embed, ...body }, deps({ lemonadeDown }))).json.ran_on

    it("the app's engine answers and the reply says the API was skipped", async () => {
      expect(await down({})).toMatchObject({
        device: 'cpu',
        planned: { runtime: 'lemonade', device: 'cuda' },
        fallback_from: [
          { runtime: 'lemonade', device: 'cuda', reason: 'It did not start.' },
          { runtime: 'onnxruntime', device: 'cuda', reason: 'Needs the NVIDIA speed-up download' }
        ]
      })
    })

    it('a request it would not have done anyway names no move', async () => {
      expect(await down({ device: 'cpu' })).toMatchObject({ fallback_from: [] })
      expect(await down({ model: 'another' })).toMatchObject({
        fallback_from: [
          { runtime: 'onnxruntime', device: 'cuda', reason: 'Needs the NVIDIA speed-up download' }
        ]
      })
    })
  })

  it('a pinned request that fails is refused, never handed over', async () => {
    const { status, json } = await ask({ ...embed, engine: 'lemonade' }, { broken: true })
    expect(status).toBe(500)
    expect(json.ok).toBeUndefined()
  })

  describe('the request log', () => {
    const records = new Map<string, AIRequestRecord>()
    beforeEach(() => {
      records.clear()
      setAIRequestSink((record) => records.set(record.id, record))
    })
    afterEach(() => setAIRequestSink(undefined))
    const kept = (): AIRequestRecord[] => [...records.values()]

    it('keeps a request, its reply and its chip', async () => {
      await ask(embed)
      expect(kept()).toHaveLength(1)
      expect(kept()[0]).toMatchObject({
        modality: 'embedding',
        source: 'API',
        status: 'completed',
        backend: 'cuda',
        request: { input: ['harbour'] },
        response: { data: [{ embedding: [1, 0] }] }
      })
    })

    it('keeps the voice clip, and the picture as a picture', async () => {
      const voice = { input: 'hi', voice: 'af_heart' }
      await ask({ type: 'tts', model: 'llamacpp', input: voice })
      await ask({ type: 'image', model: 'sd-cpp', input: { prompt: 'a boat' } })
      const [clip, picture] = kept()
      expect(clip!.response).toEqual({ audio: `data:audio/wav;base64,${btoa('RIFF')}` })
      expect(picture!.response).toMatchObject({
        data: [{ b64_json: 'data:image/png;base64,AA==' }]
      })
    })

    it('keeps both tries when the app takes over: one failed, one done', async () => {
      await ask(embed, { broken: true })
      expect(kept().map(({ status, error }) => [status, error])).toEqual([
        ['failed', 'model failed to load'],
        ['completed', undefined]
      ])
    })
  })

  it('does search on Vulkan too', async () => {
    const { json } = await ask(embed, { chip: 'vulkan' })
    expect(json.ran_on).toMatchObject({ runtime: 'lemonade', device: 'vulkan', fallback_from: [] })
  })

  it("waits behind the app's engines for voice on Vulkan, for video, and when it is not ours", async () => {
    const speech = { type: 'tts', model: 'llamacpp', input: { input: 'hi', voice: 'af_heart' } }
    const vulkan = await ask(speech, { chip: 'vulkan' })
    const video = await ask({ type: 'video', model: 'wan2.2-ti2v-5b', input: { prompt: 'a boat' } })
    const someone = await ask(embed, { ours: false })
    expect([vulkan.asked, video.asked, someone.asked]).toEqual([0, 0, 0])
  })
})

describe('POST /v1/run on Lemonade', () => {
  const pro: EngineRunDeps['gatewayJson'] = async () => ({ status: 200, body: {} })
  const run = async (
    body: Record<string, unknown>,
    gatewayJson: EngineRunDeps['gatewayJson'] = pro,
    ranOn?: { device: string; ops?: Record<string, number> },
    more: Partial<EngineRunDeps> = {},
    chip?: string
  ): Promise<{
    status: number
    json: Record<string, unknown>
    seen: { url: string; type: string; body: string }[]
  }> => {
    const host = await lemonade(ranOn, chip)
    try {
      const reply = await call(
        '/v1/run',
        { engine: 'lemonade', ...body },
        deps({ gatewayJson, lemonade: { url: host.url, key: LOCK }, ...more })
      )
      return { ...reply, seen: host.seen }
    } finally {
      host.close()
    }
  }

  it('streams chat word by word, and says which chip runs it on the headers and in a last frame', async () => {
    const host = await lemonade()
    const d = deps({ gatewayJson: pro, lemonade: { url: host.url, key: LOCK } })
    server = http.createServer((req, res) => void handleRun(req, res, 'test', d))
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/run`, {
        method: 'POST',
        body: JSON.stringify({
          engine: 'lemonade',
          type: 'chat',
          model: 'llamacpp',
          stream: true,
          input: { messages: [] }
        })
      })
      expect(res.headers.get('content-type')).toBe('text/event-stream')
      expect(res.headers.get('x-ogai-ran-device')).toBe('vulkan')
      const words = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      expect((await words.read()).value).toBe('data: one\n\n')
      host.firstWordRead()
      let rest = ''
      for (let part = await words.read(); !part.done; part = await words.read()) rest += part.value
      expect(rest.startsWith('data: two\n\n')).toBe(true)
      const last = JSON.parse(rest.trim().split('\n\n').at(-1)!.slice('data: '.length))
      expect(last.ran_on).toMatchObject({ runtime: 'lemonade', device: 'vulkan' })
      expect(JSON.parse(host.seen[0]!.body)).toMatchObject({ stream: true })
    } finally {
      host.close()
    }
  })

  it('runs search and says which chip ran it', async () => {
    const { status, json } = await run({
      type: 'embed',
      model: 'llamacpp',
      input: { input: ['hi'] }
    })
    expect(status).toBe(200)
    expect(json.data).toEqual([{ embedding: [1, 0] }])
    expect(json.ran_on).toMatchObject({ runtime: 'lemonade', device: 'vulkan', fallback_from: [] })
  })

  it('believes what the engine counted over the backend Lemonade was set to', async () => {
    const body = { type: 'embed', model: 'llamacpp', input: { input: ['hi'] } }
    const moved = await run(body, pro, { device: 'CPU' })
    // engine: 'lemonade' pins the request, so work that moved to the processor is refused, not passed off.
    expect(moved.status).toBe(409)
    expect(moved.json.ran_on).toMatchObject({
      device: 'cpu',
      backend_reported: 'CPU',
      fallback_from: [{ device: 'vulkan' }]
    })
    const same = await run(body, pro, { device: 'Vulkan0' })
    expect(same.json.ran_on).toMatchObject({ device: 'vulkan', fallback_from: [] })
  })

  it('says Neural Engine only when it did its part of the speech', async () => {
    const ask = (ops: Record<string, number>): ReturnType<typeof run> =>
      run(
        { type: 'stt', model: 'whispercpp', device: 'ane', input: { audio: 'UklGRg==' } },
        pro,
        { device: 'MTL0', ops },
        {},
        'ane'
      )
    expect((await ask({ ANE: 105, MTL0: 899 })).json.ran_on).toMatchObject({
      device: 'ane',
      fallback_from: []
    })
    expect((await ask({ 'Core ML GPU': 210, MTL0: 841 })).status).toBe(409)
  })

  it('sends speech as the audio form Lemonade reads', async () => {
    const { json, seen } = await run({
      type: 'stt',
      model: 'whispercpp',
      input: { audio: Buffer.from('RIFF-audio').toString('base64') }
    })
    expect(json).toMatchObject({ text: 'hello', ran_on: { device: 'vulkan' } })
    expect(seen[0]?.type).toMatch(/^multipart\/form-data; boundary=/)
    expect(seen[0]?.body).toContain('RIFF-audio')
  })

  it('asks Whisper for the whole transcript and answers in the format the caller asked for', async () => {
    const audio = Buffer.from('RIFF-audio').toString('base64')
    // json and text make Whisper skip timestamps and drop words across its 30 s windows.
    const plain = await run({ type: 'stt', model: 'whispercpp', input: { audio } })
    expect(plain.seen[0]?.body).toMatch(/name="response_format"\r\n\r\nverbose_json\r\n/)
    expect(Object.keys(plain.json).sort()).toEqual(['ran_on', 'text'])
    expect(plain.json.text).toBe('hello')

    const text = await run({
      type: 'stt',
      model: 'whispercpp',
      input: { audio, response_format: 'text' }
    })
    expect(text.seen[0]?.body).toMatch(/name="response_format"\r\n\r\nverbose_json\r\n/)
    expect(text.json.headers).toMatchObject({
      'content-type': 'text/plain; charset=utf-8',
      'x-ogai-ran-device': 'vulkan'
    })

    // A caller that asked for segments gets Lemonade's own reply.
    const verbose = await run({
      type: 'stt',
      model: 'whispercpp',
      input: { audio, response_format: 'verbose_json' }
    })
    expect(verbose.json).toMatchObject({ text: 'hello', segments: [{ text: 'hello' }] })
  })

  it('speaks, and says on the headers which chip made the audio', async () => {
    const { status, json } = await run({
      type: 'tts',
      model: 'llamacpp',
      input: { input: 'hi', voice: 'af_heart' }
    })
    expect(status).toBe(200)
    expect(json.headers).toMatchObject({
      'content-type': 'audio/wav',
      'x-ogai-ran-runtime': 'lemonade',
      'x-ogai-ran-device': 'vulkan'
    })
  })

  it('waits for a video to finish and links to the clip', async () => {
    const { status, json } = await run({
      type: 'video',
      model: 'sd-cpp',
      input: { prompt: 'a boat on a lake' }
    })
    expect(status).toBe(200)
    expect(json).toMatchObject({ status: 'completed', ran_on: { device: 'vulkan' } })
    // Lemonade is locked, so the link goes through the app, which holds the key.
    expect(json.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/run\/videos\/job-1\/content$/)
  })

  it('sends a picture model the same settings our own engine gets', async () => {
    const model = 'offgrid-ai/dreamshaper-xl-v2-turbo-GGUF'
    const { seen } = await run({ type: 'image', model, input: { prompt: 'a boat', steps: 6 } })
    const sent = JSON.parse(seen[0]!.body) as Record<string, unknown>
    expect(sent).toMatchObject({ steps: 6, sample_method: 'dpm++2m', scheduler: 'karras' })
    expect(sent.negative_prompt).toContain('blurry')
    expect(sent.size).toMatch(/^\d+x\d+$/)
  })

  it("draws the chat model's richer prompt, and says so", async () => {
    const { json, seen } = await run(
      { type: 'image', model: 'dream', input: { prompt: 'a boat' } },
      pro,
      undefined,
      { enhanceImagePrompt: async (prompt) => `${prompt} at dawn` }
    )
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ prompt: 'a boat at dawn' })
    expect(json.revised_prompt).toBe('a boat at dawn')
  })

  it('prepares a chat as the app does: system message first, the thinking switch the model reads', async () => {
    const said = [
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'be brief' }
    ]
    const host = await lemonade()
    const input = { messages: said, chat_template_kwargs: { enable_thinking: true } }
    const key = { lemonade: { url: host.url, key: LOCK } }
    const body = { type: 'chat', model: 'llamacpp', engine: 'lemonade', stream: true, input }
    const reply = call('/v1/run', body, deps(key))
    while (!host.firstWordRead()) await new Promise((resolve) => setImmediate(resolve))
    await reply
    host.close()
    const sent = JSON.parse(host.seen[0]!.body) as Record<string, unknown>
    expect((sent.messages as { role: string }[]).map(({ role }) => role)).toEqual([
      'system',
      'user'
    ])
    expect(sent.chat_template_kwargs).toEqual({ reasoning_strength: 'high' })
  })

  it('sends a Spanish voice the sounds, not the letters', async () => {
    const input = { input: 'La biblioteca abre a las nueve.', voice: 'ef_dora' }
    const { seen } = await run({ type: 'tts', model: 'kokoro-82m', input })
    const sent = JSON.parse(seen[0]!.body) as Record<string, unknown>
    expect(sent.raw_prompt).toBe(true)
    expect(sent.input).toMatch(/ˈ/)
    expect(sent.input).not.toContain('biblioteca')
  })

  it('leaves English as written, and refuses a voice it cannot speak', async () => {
    const english = { input: 'The library opens at nine.', voice: 'af_heart' }
    const spoken = await run({ type: 'tts', model: 'kokoro-82m', input: english })
    expect(JSON.parse(spoken.seen[0]!.body)).toMatchObject(english)
    const japanese = { input: '図書館', voice: 'jf_tebukuro' }
    const refused = await run({ type: 'tts', model: 'kokoro-82m', input: japanese })
    expect(refused.status).toBe(422)
    expect(refused.seen).toEqual([])
  })

  it('starts from the picture it is given', async () => {
    const input = { prompt: 'a boat', input_references: ['data:image/png;base64,AAAA'] }
    const { seen } = await run({ type: 'image', model: 'dream', input }, pro, undefined, {
      fetchImage: async () => ({ data: Buffer.from('PICTURE') })
    })
    const sent = JSON.parse(seen[0]!.body) as Record<string, unknown>
    expect(sent).toMatchObject({ init_image: Buffer.from('PICTURE').toString('base64') })
    expect(sent.strength).toBe(0.75)
    expect(sent.input_references).toBeUndefined()
  })

  it('sends a known video model its own settings and prompt form', async () => {
    const model = 'LingBot-Video-Dense-1.3B-Q4_K_S.gguf'
    const { seen } = await run({ type: 'video', model, input: { prompt: 'a boat', steps: 12 } })
    const sent = JSON.parse(seen[0]!.body) as Record<string, unknown>
    expect(sent).toMatchObject({ model, steps: 12, flow_shift: 3, sampling_method: 'euler' })
    expect(JSON.parse(String(sent.prompt))).toEqual({
      caption: { comprehensive_description: 'a boat' }
    })
  })

  it('hands over a clip from a locked Lemonade, and says so when there is none', async () => {
    const host = await lemonade()
    const key = { lemonade: { url: host.url, key: LOCK } }
    server = http.createServer((req, res) => void handleRunVideo(req.url!.slice(1), res, key))
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const clip = await fetch(`http://127.0.0.1:${port}/job-1`)
      expect(clip.headers.get('content-type')).toBe('video/webm')
      expect(await clip.text()).toBe('CLIP')
      expect((await fetch(`http://127.0.0.1:${port}/job-2`)).status).toBe(404)
    } finally {
      host.close()
    }
  })

  it('keeps the Pro and safety gates on video', async () => {
    const free = await run({ type: 'video', input: { prompt: 'a boat' } }, async () => null)
    expect(free.status).toBe(402)
    const photo = await run({
      type: 'video',
      input: { prompt: 'waving', image: 'data:image/png;base64,AA==' }
    })
    expect(photo.status).toBe(422)
    expect([...free.seen, ...photo.seen]).toEqual([])
  })
})
