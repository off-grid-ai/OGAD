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

it.each([
  ['with no object', '<think>a</think>I am done.'],
  ['that ends while still thinking', `<think>maybe ${STEP}`],
  ['that only thought about one', `<think>maybe ${STEP}</think>I am done.`],
  ['that thought about one again after closing', `<think>a</think>maybe ${STEP}</think>I am done.`]
])('finds nothing in a reply %s', (_, reply) => {
  expect(extractJsonObject(reply)).toBeNull()
})
