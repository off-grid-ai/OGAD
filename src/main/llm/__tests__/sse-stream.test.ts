/**
 * Regression tests for the SSE streaming parse: frame handling (data: prefix, [DONE], partial JSON, blank).
 * Real inputs, no mocks. OGAI-E tests telling the thinking from the answer.
 */

import { describe, it, expect } from 'vitest'
import { parseSseLine, displayableReasoningDelta, createToolCallAccumulator } from '../sse-stream'

describe('parseSseLine', () => {
  it("reads a gateway's wait status from a frame with no choices", () => {
    expect(
      parseSseLine(
        'data: {"object":"chat.completion.chunk","choices":[],"offgrid_status":{"phase":"queued","ahead":2}}'
      )
    ).toEqual({ delta: {}, finishReason: null, status: { phase: 'queued', ahead: 2 } })
  })

  it('reads an error the server reports inside the stream', () => {
    expect(parseSseLine('data: {"error":{"message":"Model could not be selected."}}')).toEqual({
      delta: {},
      finishReason: null,
      error: 'Model could not be selected.'
    })
  })

  it('parses a normal content delta frame', () => {
    const d = parseSseLine('data: {"choices":[{"delta":{"content":"hi"}}]}')
    expect(d).toEqual({ delta: { content: 'hi' }, finishReason: null })
  })

  it('parses a reasoning_content delta frame', () => {
    const d = parseSseLine('data: {"choices":[{"delta":{"reasoning_content":"why"}}]}')
    expect(d).toEqual({ delta: { reasoning_content: 'why' }, finishReason: null })
  })

  it('projects OpenRouter structured reasoning text without encrypted payloads', () => {
    const frame = parseSseLine(
      'data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","text":"Checking the route. "},{"type":"reasoning.summary","summary":"Compared prices."},{"type":"reasoning.encrypted","data":"secret"}]}}]}'
    )

    expect(frame).not.toBeNull()
    expect(displayableReasoningDelta(frame!.delta)).toBe('Checking the route. Compared prices.')
  })

  it('handles an untrimmed line with leading/trailing whitespace (trims internally)', () => {
    const d = parseSseLine('  data: {"choices":[{"delta":{"content":"x"}}]}  ')
    expect(d).toEqual({ delta: { content: 'x' }, finishReason: null })
  })

  it('returns null for the [DONE] sentinel', () => {
    expect(parseSseLine('data: [DONE]')).toBeNull()
  })

  it('returns null for a non-data line (e.g. an SSE comment / blank)', () => {
    expect(parseSseLine(': keep-alive')).toBeNull()
    expect(parseSseLine('')).toBeNull()
    expect(parseSseLine('event: message')).toBeNull()
  })

  it('returns null for a partial / unparsable JSON frame', () => {
    expect(parseSseLine('data: {"choices":[{"delta":')).toBeNull()
  })

  it('returns null when the frame parses but has no delta object', () => {
    expect(parseSseLine('data: {"choices":[{}]}')).toBeNull()
    expect(parseSseLine('data: {"foo":1}')).toBeNull()
  })

  it('returns the empty delta object for an empty delta (no content/reasoning keys)', () => {
    // choices[0].delta === {} is a valid object - callers guard on the keys.
    expect(parseSseLine('data: {"choices":[{"delta":{}}]}')).toEqual({
      delta: {},
      finishReason: null
    })
  })

  it('preserves a terminal length reason even when the frame has no delta', () => {
    expect(parseSseLine('data: {"choices":[{"finish_reason":"length"}]}')).toEqual({
      delta: {},
      finishReason: 'length'
    })
  })
})

describe('createToolCallAccumulator - reporting calls while the round streams', () => {
  it('reports each call once the next one starts, and the last one when the stream ends', () => {
    const ready: string[] = []
    const acc = createToolCallAccumulator((call) => ready.push(call.arguments))
    acc.push([
      { index: 0, id: 'a', function: { name: 'generate_image', arguments: '{"prompt":' } } as never
    ])
    acc.push([{ index: 0, function: { arguments: '"page 1"}' } }])
    expect(ready).toEqual([])
    acc.push([
      {
        index: 1,
        id: 'b',
        function: { name: 'generate_image', arguments: '{"prompt":"page 2"}' }
      } as never
    ])
    expect(ready).toEqual(['{"prompt":"page 1"}'])
    acc.end()
    acc.end()
    expect(ready).toEqual(['{"prompt":"page 1"}', '{"prompt":"page 2"}'])
  })
})

describe('createToolCallAccumulator - assembling streamed tool_calls', () => {
  it('assembles one tool call from its streamed fragments (name + concatenated args)', () => {
    const acc = createToolCallAccumulator()
    // Mirrors the real gemma/llama-server stream: first frame has id+name, then args pieces.
    acc.push([
      {
        index: 0,
        id: 'call_1',
        type: 'function',
        function: { name: 'web_search', arguments: '{' }
      } as never
    ])
    acc.push([{ index: 0, function: { arguments: '"query"' } }])
    acc.push([{ index: 0, function: { arguments: ':"tokyo"}' } }])
    expect(acc.list()).toEqual([
      { id: 'call_1', name: 'web_search', arguments: '{"query":"tokyo"}' }
    ])
    expect(JSON.parse(acc.list()[0]!.arguments)).toEqual({ query: 'tokyo' })
  })

  it('keeps parallel tool calls separate by index', () => {
    const acc = createToolCallAccumulator()
    acc.push([{ index: 0, id: 'a', function: { name: 'web_search', arguments: '{"q":1}' } }])
    acc.push([{ index: 1, id: 'b', function: { name: 'calculator', arguments: '{"e":"1+1"}' } }])
    acc.push([{ index: 0, function: { arguments: '' } }])
    const list = acc.list()
    expect(list.map((c) => c.name)).toEqual(['web_search', 'calculator'])
    expect(list[1]).toEqual({ id: 'b', name: 'calculator', arguments: '{"e":"1+1"}' })
  })

  it('is a no-op on undefined/empty and drops fragments that never got a name', () => {
    const acc = createToolCallAccumulator()
    acc.push(undefined)
    acc.push([])
    expect(acc.list()).toEqual([])
    // A stray args-only fragment with no name is dropped (not a real call).
    acc.push([{ index: 0, function: { arguments: '{}' } }])
    expect(acc.list()).toEqual([])
  })

  it('sorts by index regardless of arrival order', () => {
    const acc = createToolCallAccumulator()
    acc.push([{ index: 2, id: 'c', function: { name: 'third', arguments: '{}' } }])
    acc.push([{ index: 0, id: 'a', function: { name: 'first', arguments: '{}' } }])
    expect(acc.list().map((c) => c.name)).toEqual(['first', 'third'])
  })
})
