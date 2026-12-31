import { describe, expect, it } from 'vitest'
import { backgroundJob, CHAT_JOB, ModalityQueue } from '../queue'

/** A question on screen: `answer` is the person's click. */
function question(): { asked: Promise<string>; answer: (choice: string) => void } {
  let answer!: (choice: string) => void
  const asked = new Promise<string>((resolve) => (answer = resolve))
  return { asked, answer }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))

describe('a chat that waits for the person', () => {
  it('lets another chat answer, then takes its turn again after the click', async () => {
    const queue = new ModalityQueue()
    const card = question()
    const events: string[] = []
    const first = queue.run(CHAT_JOB, async () => {
      events.push('first asks')
      const choice = await queue.whileWaiting(() => card.asked)
      events.push(`first goes on: ${choice}`)
    })
    let finishSecond!: () => void
    const second = queue.run(CHAT_JOB, async () => {
      events.push('second answers')
      await new Promise<void>((resolve) => (finishSecond = resolve))
      events.push('second done')
    })
    await settle()
    expect(events).toEqual(['first asks', 'second answers'])

    // Two chats never use the model at once: the first waits for the second to finish.
    card.answer('run')
    await settle()
    expect(events).toEqual(['first asks', 'second answers'])
    finishSecond()
    await Promise.all([first, second])
    expect(events.slice(2)).toEqual(['second done', 'first goes on: run'])
    expect(queue.getState()).toEqual({ running: [], queued: [] })
  })

  it('holds its place again after the click, so the next chat waits', async () => {
    const queue = new ModalityQueue()
    let finish!: () => void
    const first = queue.run(CHAT_JOB, async () => {
      await queue.whileWaiting(async () => 'run')
      await new Promise<void>((resolve) => (finish = resolve))
    })
    await settle()
    let started = false
    const second = queue.run(CHAT_JOB, async () => {
      started = true
    })
    await settle()
    expect(started).toBe(false)
    finish()
    await Promise.all([first, second])
    expect(started).toBe(true)
  })

  it('ends at once when it is stopped after the click, and does nothing with the answer', async () => {
    const queue = new ModalityQueue()
    const stop = new AbortController()
    const card = question()
    let acted = false
    const first = queue.run(CHAT_JOB, async () => {
      await queue.whileWaiting(() => card.asked, stop.signal)
      acted = true
    })
    let finishSecond!: () => void
    const second = queue.run(
      CHAT_JOB,
      () => new Promise<void>((resolve) => (finishSecond = resolve))
    )
    await settle()
    card.answer('run')
    await settle()
    // Answered, and now in line behind the second chat: Stop still ends it.
    stop.abort()
    await expect(first).rejects.toThrow()
    expect(acted).toBe(false)
    expect(queue.getState().running).toHaveLength(1)
    finishSecond()
    await second
    expect(queue.getState()).toEqual({ running: [], queued: [] })
  })

  it('gives its place back when the question fails', async () => {
    const queue = new ModalityQueue()
    await expect(
      queue.run(CHAT_JOB, () => queue.whileWaiting(() => Promise.reject(new Error('no window'))))
    ).rejects.toThrow('no window')
    await expect(queue.run(CHAT_JOB, async () => 'next')).resolves.toBe('next')
  })

  it('lets background work run during the question and stops it after the click', async () => {
    const queue = new ModalityQueue()
    const card = question()
    let runs = 0
    const chat = queue.run(CHAT_JOB, () => queue.whileWaiting(() => card.asked))
    const background = queue.run(backgroundJob('capture'), async () => {
      runs += 1
      if (runs > 1) return
      const signal = queue.currentSignal()!
      await new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
    })
    await settle()
    expect(runs).toBe(1)
    card.answer('run')
    await Promise.all([chat, background])
    expect(runs).toBe(2)
  })
})
