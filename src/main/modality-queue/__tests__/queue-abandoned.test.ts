import { describe, expect, it } from 'vitest'
import { ModalityQueue } from '../queue'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('a job whose caller left', () => {
  it('leaves the queue while it waits, and the job after it runs', async () => {
    const q = new ModalityQueue()
    let releaseFirst!: () => void
    const first = q.run({ tier: 2, label: 'a' }, () => new Promise<void>((r) => (releaseFirst = r)))
    const leaving = new AbortController()
    let leftRan = false
    const left = q.run(
      { tier: 2, label: 'b' },
      async () => {
        leftRan = true
      },
      leaving.signal
    )
    const third = q.run({ tier: 2, label: 'c' }, async () => 'third ran')
    await tick()
    expect(q.getState().queued.map((job) => job.label)).toEqual(['b', 'c'])

    leaving.abort(new Error('The client disconnected.'))
    await expect(left).rejects.toThrow('The client disconnected.')
    expect(q.getState().queued.map((job) => job.label)).toEqual(['c'])

    releaseFirst()
    await first
    await expect(third).resolves.toBe('third ran')
    expect(leftRan).toBe(false)
  })

  it('is let go after stallMs when it holds its slot while others wait', async () => {
    const q = new ModalityQueue({ stallMs: 40 })
    let gone = false
    // A job that never returns: its way out was lost.
    void q.run(
      { tier: 2, label: 'stuck', abandoned: () => gone },
      () => new Promise<void>(() => {})
    )
    const next = q.run({ tier: 2, label: 'next' }, async () => 'next ran')
    await tick()
    expect(q.getState().running.map((job) => job.label)).toEqual(['stuck'])

    gone = true
    await expect(next).resolves.toBe('next ran')
    expect(q.getState()).toEqual({ running: [], queued: [] })
  })

  it('keeps its slot while its caller still waits for it', async () => {
    const q = new ModalityQueue({ stallMs: 20 })
    let release!: () => void
    const running = q.run(
      { tier: 2, label: 'long', abandoned: () => false },
      () => new Promise<void>((r) => (release = r))
    )
    let nextRan = false
    const next = q.run({ tier: 2, label: 'next' }, async () => {
      nextRan = true
    })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(nextRan).toBe(false)
    release()
    await Promise.all([running, next])
    expect(nextRan).toBe(true)
  })
})
