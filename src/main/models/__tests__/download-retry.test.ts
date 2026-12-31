import { describe, expect, it, vi } from 'vitest'
import {
  downloadRetryDelayMs,
  createDownloadRetry,
  downloadFailureMessage,
  isTransientDownloadFailure,
  NETWORK_UNAVAILABLE_MESSAGE,
  STORAGE_FULL_MESSAGE,
  isTransientDownloadError,
  waitUnlessAborted
} from '../download-error'

const withCode = (message: string, code: string): Error =>
  Object.assign(new TypeError(message), { cause: { code } })

describe('isTransientDownloadError', () => {
  it('waits out a dropped or reset connection', () => {
    expect(isTransientDownloadError(new TypeError('fetch failed'))).toBe(true)
    expect(isTransientDownloadError(new TypeError('terminated'))).toBe(true)
    expect(isTransientDownloadError(withCode('fetch failed', 'ECONNRESET'))).toBe(true)
    expect(isTransientDownloadError(withCode('x', 'EAI_AGAIN'))).toBe(true)
  })

  it('waits out a busy server', () => {
    expect(isTransientDownloadError(new Error('HTTP 503 for model.gguf'))).toBe(true)
    expect(isTransientDownloadError(new Error('HTTP 429 for model.gguf'))).toBe(true)
  })

  it('fails at once on disk, missing files and bad bytes', () => {
    expect(isTransientDownloadError(new Error('HTTP 404 for model.gguf'))).toBe(false)
    expect(isTransientDownloadError(withCode('write', 'ENOSPC'))).toBe(false)
    expect(isTransientDownloadError(new Error('Not enough disk space.'))).toBe(false)
    expect(isTransientDownloadError('fetch failed')).toBe(false)
  })
})

describe('downloadRetryDelayMs', () => {
  it('backs off to once a minute', () => {
    expect([0, 1, 2, 3, 9].map(downloadRetryDelayMs)).toEqual([
      5_000, 15_000, 30_000, 60_000, 60_000
    ])
  })
})

describe('waitUnlessAborted', () => {
  it('stops waiting when the download is cancelled', async () => {
    const controller = new AbortController()
    const wait = waitUnlessAborted(60_000, controller.signal)
    controller.abort()
    await expect(wait).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('resolves after the wait', async () => {
    await expect(waitUnlessAborted(1, new AbortController().signal)).resolves.toBeUndefined()
  })
})

describe('isTransientDownloadFailure', () => {
  it('resumes downloads the network gave up on in an earlier run', () => {
    expect(isTransientDownloadFailure('fetch failed')).toBe(true)
    expect(isTransientDownloadFailure('terminated')).toBe(true)
    expect(isTransientDownloadFailure(NETWORK_UNAVAILABLE_MESSAGE)).toBe(true)
    expect(isTransientDownloadFailure('HTTP 502 for model.gguf')).toBe(true)
  })

  it('leaves disk and missing-file failures for the person to handle', () => {
    expect(isTransientDownloadFailure(STORAGE_FULL_MESSAGE)).toBe(false)
    expect(isTransientDownloadFailure('HTTP 404 for model.gguf')).toBe(false)
    expect(isTransientDownloadFailure(undefined)).toBe(false)
  })
})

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
