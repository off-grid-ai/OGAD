/** A streamed reply, read the way every model's reply is: the local engine's and an added server's. */
import { describe, it, expect } from 'vitest'
import type { Offered } from 'ogai-e'
import { createCompletionStreamAccumulator, type StreamResult } from '../stream'

const sse = (delta: unknown, finish?: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n`

interface Read {
  out: StreamResult
  shown: string
  thought: string
  started: Array<string | undefined>
}

function read(chunks: string[], offered?: Offered): Read {
  let shown = ''
  let thought = ''
  const started: Array<string | undefined> = []
  const reply = createCompletionStreamAccumulator(
    (text, kind) => {
      if (kind === 'content') shown += text
      else thought += text
    },
    (name) => started.push(name),
    undefined,
    undefined,
    offered
  )
  chunks.forEach((chunk) => reply.push(chunk))
  return { out: reply.finish(), shown, thought, started }
}

describe('a streamed reply', () => {
  it('shows the answer as it arrives and returns it whole', () => {
    const { out, shown } = read([
      sse({ content: 'Hello' }),
      sse({ content: ', world' }),
      'data: [DONE]\n'
    ])
    expect(shown).toBe('Hello, world')
    expect(out).toMatchObject({ content: 'Hello, world', toolCalls: [], finishReason: null })
  })

  it.each([['length'], [null]])(
    'never finishes a tool call the model did not finish (finish reason: %s)',
    (reason) => {
      const half = '<tool_call>{"name":"write_file","arguments":{"path":"a.md","text":"The first ha'
      const end = reason ? [sse({}, reason)] : []
      const { out } = read([sse({ content: half }), ...end], ['write_file'])
      expect(out.finishReason).toBe(reason)
      for (const call of out.toolCalls) expect(() => JSON.parse(call.arguments)).toThrow()
    }
  )

  it('says why the model stopped', () => {
    const { out } = read([sse({ content: 'capped answer' }), sse({}, 'length')])
    expect(out).toMatchObject({ content: 'capped answer', finishReason: 'length' })
  })

  it.each([
    ['reasoning_content', { reasoning_content: 'checking done' }],
    [
      'reasoning_details',
      {
        reasoning_details: [
          { type: 'reasoning.text', text: 'checking ' },
          { type: 'reasoning.summary', summary: 'done' }
        ]
      }
    ]
  ])('keeps thinking sent as %s out of the answer', (_field, delta) => {
    const { out, thought } = read([sse(delta), sse({ content: 'answer' })])
    expect(thought).toBe('checking done')
    expect(out.content).toBe('answer')
  })

  it('reads a line that arrives in two halves, and a last line with no end', () => {
    const line = sse({ content: 'spanning' })
    expect(read([line.slice(0, 10), line.slice(10)]).out.content).toBe('spanning')
    expect(read([line.trimEnd()]).out.content).toBe('spanning')
  })

  it('puts a tool call together from its pieces', () => {
    const { out, started } = read([
      sse({
        tool_calls: [
          { index: 0, id: 'c1', function: { name: 'search_memory', arguments: '{"q":' } }
        ]
      }),
      sse({ tool_calls: [{ index: 0, function: { arguments: '"fox"}' } }] })
    ])
    expect(out.toolCalls).toEqual([{ id: 'c1', name: 'search_memory', arguments: '{"q":"fox"}' }])
    expect(started).toEqual(['search_memory'])
  })
})

describe('a tool call an added server wrote as text', () => {
  const call = '<tool_call>{"name":"calculator","arguments":{"expression":"2+2"}}</tool_call>'
  const pieces = ['Let me see. ', call.slice(0, 6), call.slice(6, 40), call.slice(40)]

  it('is made, and never shown', () => {
    const { out, shown } = read(
      pieces.map((content) => sse({ content })),
      ['calculator']
    )
    expect(out.toolCalls).toEqual([
      { id: expect.any(String), name: 'calculator', arguments: '{"expression":"2+2"}' }
    ])
    expect(out.content.trim()).toBe('Let me see.')
    expect(shown.trim()).toBe('Let me see.')
  })

  it('is hidden and not made on a turn with no tools', () => {
    const { out, shown } = read(
      pieces.map((content) => sse({ content })),
      []
    )
    expect(out.toolCalls).toEqual([])
    expect(shown.trim()).toBe('Let me see.')
  })

  it('stays as words when the model was never given tools', () => {
    expect(read([sse({ content: call })]).out.content).toBe(call)
  })

  it('does not double a call the server also sent properly', () => {
    const { out } = read(
      [
        sse({ content: call }),
        sse({
          tool_calls: [{ index: 0, id: 'c1', function: { name: 'calculator', arguments: '{}' } }]
        })
      ],
      ['calculator']
    )
    expect(out.toolCalls.map((made) => made.id)).toEqual(['c1'])
  })
})
