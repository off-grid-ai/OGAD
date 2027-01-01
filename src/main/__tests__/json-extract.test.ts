import { expect, it } from 'vitest'
import { extractJsonObject } from '../json-extract'

const STEP = '{"action":"click"}'

it.each([
  ['on its own', STEP],
  ['after a thought', `<think>maybe {"x":1}</think>${STEP}`],
  ['after a thought the prompt opened', `maybe {"x":1}</think>${STEP}`],
  ['after thinking closed twice', `<think>a</think>b {"x":1}</think>${STEP}`],
  ['before a stray close', `<think>a</think>${STEP}</think>`]
])('finds the step %s', (_, reply) => {
  expect(extractJsonObject(reply)).toBe(STEP)
})

it('finds nothing in a reply with no object', () => {
  expect(extractJsonObject('<think>a</think>I am done.')).toBeNull()
})
