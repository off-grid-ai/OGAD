import { describe, expect, it, vi } from 'vitest'
import {
  createDownloadRetry,
  downloadFailureMessage,
  isTransientDownloadFailure
} from '../download-error'

const withCode = (message: string, code: string): Error =>
  Object.assign(new TypeError(message), { cause: { code } })

describe('what a dropped download says', () => {
  it.each([
    new TypeError('fetch failed'),
    new TypeError('terminated'),
    withCode('read ECONNRESET', 'ECONNRESET'),
    new Error('HTTP 503 for model.gguf')
  ])('has no technical words in it, and still resumes later: %s', (error) => {
    const said = downloadFailureMessage(error)
    expect(said).not.toMatch(/fetch|terminated|ECONN|HTTP/)
    expect(isTransientDownloadFailure(said)).toBe(true)
  })

  it('keeps waiting when the computer says it is online but nothing can be reached', () => {
    vi.useFakeTimers()
    try {
      const retry = createDownloadRetry(() => true)
      vi.advanceTimersByTime(60 * 60_000)
      expect(retry.next(withCode('fetch failed', 'ENOTFOUND'))?.waiting).toBe(
        'Waiting for the internet. It carries on by itself.'
      )
      vi.advanceTimersByTime(60 * 60_000)
      expect(retry.next(new Error('HTTP 503 for model.gguf'))).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
