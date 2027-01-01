import { describe, it, expect } from 'vitest'
import { shouldQueue, enqueue, dequeue, queuedCount } from '../chat-queue'

describe('chat-queue routing', () => {
  it('queues only when THAT conversation is already generating', () => {
    const gen = new Set(['a'])
    expect(shouldQueue('a', gen)).toBe(true)
    expect(shouldQueue('b', gen)).toBe(false)
    expect(shouldQueue(null, gen)).toBe(false) // fresh chat always runs
  })

  it('enqueue/dequeue is FIFO and immutable', () => {
    const q0: Record<string, string[]> = {}
    const q1 = enqueue(q0, 'a', 'first')
    const q2 = enqueue(q1, 'a', 'second')
    expect(q0).toEqual({}) // original untouched
    expect(queuedCount(q2, 'a')).toBe(2)
    const { item, next } = dequeue(q2, 'a')
    expect(item).toBe('first')
    expect(queuedCount(next, 'a')).toBe(1)
  })
})

it('sends a priority message before queued messages without losing their order', () => {
  let queue = enqueue({}, 'a', 'first')
  queue = enqueue(queue, 'a', 'second')
  queue = enqueue(queue, 'b', 'other chat')
  queue = enqueue(queue, 'a', 'send now', true)
  for (const expected of ['send now', 'first', 'second']) {
    const next = dequeue(queue, 'a')
    expect(next.item).toBe(expected)
    queue = next.next
  }
  expect(dequeue(queue, 'b').item).toBe('other chat')
})
