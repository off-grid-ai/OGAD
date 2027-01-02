import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-active-text-model-'))

vi.mock('electron', () => ({
  app: { getPath: () => TMP_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

import { llm } from '../llm'
import {
  removeRemoteVisionServer,
  setRemoteVisionServerSettings
} from '../vision/remote-vision-server'
import { planTask } from '../tools/planner'
import { toolChat } from '../tools'

interface RecordedRequest {
  body: Record<string, unknown>
  authorization?: string
}

interface RemoteTurn {
  content?: string
  reasoning?: string
  toolCall?: { id: string; name: string; arguments: string }
  error?: { status: number; body: unknown }
  hold?: boolean
}

const turns: RemoteTurn[] = []
const requests: RecordedRequest[] = []
let remoteServer: http.Server
let remoteServerId = ''

function completionFrames(turn: RemoteTurn): string[] {
  const frame = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\n`
  return [
    ...(turn.reasoning ? [frame({ reasoning_content: turn.reasoning })] : []),
    ...(turn.toolCall
      ? [
          frame({
            tool_calls: [
              {
                index: 0,
                id: turn.toolCall.id,
                type: 'function',
                function: {
                  name: turn.toolCall.name,
                  arguments: turn.toolCall.arguments
                }
              }
            ]
          })
        ]
      : []),
    ...(turn.content ? [frame({ content: turn.content })] : []),
    frame({}, turn.toolCall ? 'tool_calls' : 'stop'),
    'data: [DONE]\n\n'
  ]
}

function startRemoteServer(): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            data: [
              {
                id: 'openai/gpt-5.6',
                name: 'GPT-5.6',
                reasoning: { mandatory: false },
                supported_parameters: ['tools', 'temperature', 'top_p']
              },
              {
                id: 'bytedance-research/ui-tars-1.5-7b',
                name: 'UI-TARS 1.5 7B',
                supported_parameters: ['temperature', 'top_p']
              }
            ]
          })
        )
        return
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404).end()
        return
      }
      let rawBody = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => {
        rawBody += chunk
      })
      request.on('end', () => {
        requests.push({
          body: JSON.parse(rawBody) as Record<string, unknown>,
          ...(request.headers.authorization ? { authorization: request.headers.authorization } : {})
        })
        const turn = turns.shift() ?? { content: '' }
        if (turn.error) {
          response.writeHead(turn.error.status, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify(turn.error.body))
          return
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const frames = completionFrames(turn)
        const visibleFrames = turn.hold
          ? frames.filter((candidate) => !candidate.includes('[DONE]'))
          : frames
        for (const candidate of visibleFrames) response.write(candidate)
        if (!turn.hold) response.end()
      })
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

beforeAll(async () => {
  remoteServer = await startRemoteServer()
  const port = (remoteServer.address() as AddressInfo).port
  const settings = setRemoteVisionServerSettings({
    provider: 'openrouter',
    name: 'Test OpenRouter',
    endpoint: `http://127.0.0.1:${port}`,
    model: 'openai/gpt-5.6',
    apiKey: 'test-api-key'
  })
  remoteServerId = settings.activeServerId ?? ''
})

beforeEach(() => {
  turns.length = 0
  requests.length = 0
})

afterAll(async () => {
  if (remoteServerId) removeRemoteVisionServer(remoteServerId)
  await new Promise<void>((resolve, reject) => {
    remoteServer.close((error) => (error ? reject(error) : resolve()))
  })
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true })
  } catch {
    // Best effort after the SQLite test process releases its handles.
  }
})

describe('active text model transport', () => {
  it.each([false, true])(
    'keeps comic prose across image tool rounds (text calls: %s)',
    async (textCalls) => {
      const plan =
        'Book title: STATIC RAIN\n\n| Page | Story |\n| --- | --- |\n| 1 | The pilot returns. |'
      const continuation = 'The second page follows the pilot into the tower.'
      const final = 'Both pages are queued.'
      for (const [index, content] of [plan, continuation].entries()) {
        const args = JSON.stringify({
          prompt: `Noir comic page ${index + 1}`,
          enhance_prompt: false
        })
        turns.push({
          reasoning: 'Prepare the next illustration.',
          content: textCalls
            ? `${content}\n<tool_call>{"name":"generate_image","arguments":${args}}</tool_call>`
            : content,
          ...(textCalls
            ? {}
            : {
                toolCall: { id: `image_${index}`, name: 'generate_image', arguments: args }
              })
        })
      }
      turns.push({ content: final })
      const visible: string[] = []
      const result = await toolChat('Create 2 images for a noir comic book.', [], {
        imageAvailable: true,
        onDelta: (text, kind) => {
          if (kind === 'content') visible.push(text)
        }
      })
      expect(visible.join('')).toContain(plan)
      expect(result.answer).toBe([plan, continuation, final].join('\n\n'))
      expect(result.imageRequests).toEqual([
        { prompt: 'Noir comic page 1', enhancePrompt: false },
        { prompt: 'Noir comic page 2', enhancePrompt: false }
      ])
    }
  )

  it('uses the selected OpenRouter model for planner, chat, and tools', async () => {
    turns.push(
      { content: JSON.stringify({ steps: [] }) },
      { reasoning: 'Use the active remote model.', content: 'Remote chat answer.' },
      {
        reasoning: 'Call the requested tool.',
        toolCall: { id: 'call_time', name: 'get_datetime', arguments: '{}' }
      }
    )

    await expect(planTask('Answer directly.', [], [])).resolves.toEqual({ steps: [] })

    const deltas: Array<{ text: string; kind: 'content' | 'reasoning' }> = []
    const chatResult = await llm.chatStream(
      'Use the selected model.',
      [],
      (text, kind) => deltas.push({ text, kind }),
      { thinking: true },
      700,
      5_000
    )
    expect(chatResult.content).toBe('Remote chat answer.')
    expect(deltas).toEqual([
      { text: 'Use the active remote model.', kind: 'reasoning' },
      { text: 'Remote chat answer.', kind: 'content' }
    ])

    const toolResult = await llm.streamChat(
      [{ role: 'user', content: 'What time is it?' }],
      () => {},
      {
        thinking: true,
        topP: 0.8,
        maxTokens: 900,
        tools: [
          {
            type: 'function',
            function: { name: 'get_datetime', parameters: { type: 'object' } }
          }
        ],
        toolChoice: 'auto'
      },
      5_000
    )
    expect(toolResult.toolCalls).toEqual([
      { id: 'call_time', name: 'get_datetime', arguments: '{}' }
    ])

    expect(requests).toHaveLength(3)
    expect(requests.every(({ body }) => body.model === 'openai/gpt-5.6')).toBe(true)
    expect(requests.every(({ body }) => body.stream === true)).toBe(true)
    expect(requests.every(({ authorization }) => authorization === 'Bearer test-api-key')).toBe(
      true
    )
    expect(requests[0]?.body.response_format).toBeTruthy()
    expect(requests[0]?.body.response_format).toMatchObject({
      type: 'json_schema',
      json_schema: {
        name: 'task_plan',
        strict: true,
        schema: {
          additionalProperties: false,
          properties: {
            steps: {
              items: {
                additionalProperties: false,
                properties: {
                  args: { type: 'string' },
                  bindings: { items: { additionalProperties: false } }
                }
              }
            }
          }
        }
      }
    })
    expect(requests[0]?.body.reasoning).toEqual({ effort: 'medium' })
    expect(requests[1]?.body.reasoning).toEqual({ effort: 'medium' })
    expect(requests[2]?.body).toMatchObject({
      reasoning: { effort: 'medium' },
      top_p: 0.8,
      tool_choice: 'auto'
    })
    expect(requests[2]?.body.tools).toHaveLength(1)
  })

  it('does not send tools to a selected OpenRouter model without native tool support', async () => {
    setRemoteVisionServerSettings({
      serverId: remoteServerId,
      provider: 'openrouter',
      name: 'Test OpenRouter',
      endpoint: `http://127.0.0.1:${(remoteServer.address() as AddressInfo).port}`,
      model: 'bytedance-research/ui-tars-1.5-7b',
      apiKey: 'test-api-key'
    })

    try {
      const result = await toolChat('web_search for Ali.', [])
      expect(result).toMatchObject({
        answer: expect.stringContaining('UI-TARS 1.5 7B cannot act as the Chat tool planner'),
        toolCalls: []
      })
      expect(result.answer).toContain('Select it as the Computer Use specialist instead')
      expect(requests).toHaveLength(0)

      await expect(
        llm.streamChat(
          [{ role: 'user', content: 'Send a message.' }],
          () => {},
          {
            tools: [
              {
                type: 'function',
                function: { name: 'send_message', parameters: { type: 'object' } }
              }
            ]
          },
          5_000
        )
      ).rejects.toThrow('UI-TARS 1.5 7B cannot act as the Chat tool planner')
      expect(requests).toHaveLength(0)
    } finally {
      setRemoteVisionServerSettings({
        serverId: remoteServerId,
        provider: 'openrouter',
        name: 'Test OpenRouter',
        endpoint: `http://127.0.0.1:${(remoteServer.address() as AddressInfo).port}`,
        model: 'openai/gpt-5.6',
        apiKey: 'test-api-key'
      })
    }
  })

  it('aborts an in-flight selected-remote request and returns only received evidence', async () => {
    turns.push({ content: 'Partial remote answer.', hold: true })
    const controller = new AbortController()

    const result = await llm.chatStream(
      'Stop this request.',
      [],
      (_text, kind) => {
        if (kind === 'content') controller.abort()
      },
      { signal: controller.signal },
      500,
      5_000
    )

    expect(result.content).toBe('Partial remote answer.')
    expect(requests).toHaveLength(1)
  })

  it('asks a server that refuses the summary format for the summary in words', async () => {
    const summary = '## Goal\nA three-day Lisbon trip in May for two.'
    turns.push(
      {
        error: {
          status: 400,
          body: { error: { message: 'response_format json_schema is not supported' } }
        }
      },
      { content: summary },
      { content: 'Added a day trip to Sintra.' }
    )
    const activities: unknown[] = []
    // This server does not say how much it holds, so its window is taken as 1M tokens.
    const result = await toolChat(
      'Add a day trip',
      [
        { role: 'user', content: 'Plan a trip to Lisbon' },
        { role: 'assistant', content: 'museum detail '.repeat(260_000) }
      ],
      { onActivity: (activity) => activities.push(activity) }
    )

    expect(result.answer).toBe('Added a day trip to Sintra.')
    expect(requests[0]!.body.response_format).toMatchObject({ type: 'json_schema' })
    expect(requests[1]!.body).not.toHaveProperty('response_format')
    expect(activities).toContainEqual({ kind: 'compacted', label: 'Compacted', summary })
  })

  it('surfaces the selected remote provider error without trying a local model', async () => {
    turns.push({
      error: {
        status: 429,
        body: {
          error: {
            message: 'Rate limit reached.',
            metadata: { provider_name: 'OpenRouter', raw: 'Try again later.' }
          }
        }
      }
    })

    await expect(
      llm.chatMessages([{ role: 'user', content: 'Use the selected model.' }], 5_000, 200)
    ).rejects.toThrow('Remote text model returned HTTP 429 from OpenRouter: Try again later.')
    expect(requests).toHaveLength(1)
  })
})
