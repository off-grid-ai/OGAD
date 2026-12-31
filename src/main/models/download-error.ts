const NETWORK_UNAVAILABLE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH'])
const STORAGE_CAPACITY_CODES = new Set(['ENOSPC', 'EDQUOT'])

export const STORAGE_FULL_MESSAGE =
  'Not enough disk space to finish this download. Free some space, then try again.'

export const NETWORK_UNAVAILABLE_MESSAGE =
  'Unable to download model: network unavailable. Check your connection and retry.'

export const CONNECTION_LOST_MESSAGE = 'The connection dropped. Try again to carry on from here.'

export const SERVER_BUSY_MESSAGE =
  "The download server isn't answering. Try again in a few minutes."

interface ErrorWithCause {
  message?: unknown
  code?: unknown
  cause?: unknown
}

function errorCode(error: unknown): unknown {
  const outer = typeof error === 'object' && error !== null ? (error as ErrorWithCause) : undefined
  const cause =
    typeof outer?.cause === 'object' && outer.cause !== null
      ? (outer.cause as ErrorWithCause)
      : undefined
  return outer?.code ?? cause?.code
}

/** Whether a failed write exhausted the target volume or its quota. */
export function isStorageCapacityError(error: unknown): boolean {
  const code = errorCode(error)
  return typeof code === 'string' && STORAGE_CAPACITY_CODES.has(code)
}

/** Whether a download failed because this computer could not reach the network at all. */
export function isNetworkUnavailable(error: unknown): boolean {
  const code = errorCode(error)
  return typeof code === 'string' && NETWORK_UNAVAILABLE_CODES.has(code)
}

function thrownValueMessage(error: unknown): string {
  if (error === null) return 'null'
  if (typeof error === 'string') return error
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') {
    return `${error}`
  }
  if (typeof error === 'symbol') return error.description ?? 'Symbol'
  return 'Model download failed.'
}

/** The downloader's own HTTP failure: `HTTP <status> for <file>`. */
const HTTP_FILE_FAILURE = /^HTTP (\d{3}) for (.+)$/

/** Normalize runtime/network errors at the download boundary while preserving
 * specific failures (disk full, HTTP status, integrity errors) verbatim. */
export function downloadFailureMessage(error: unknown): string {
  const outer = typeof error === 'object' && error !== null ? (error as ErrorWithCause) : undefined
  if (isNetworkUnavailable(error)) return NETWORK_UNAVAILABLE_MESSAGE
  if (isStorageCapacityError(error)) return STORAGE_FULL_MESSAGE
  if (isTransientDownloadError(error)) {
    return error instanceof Error && TRANSIENT_HTTP.test(error.message)
      ? SERVER_BUSY_MESSAGE
      : CONNECTION_LOST_MESSAGE
  }
  const missing = error instanceof Error ? HTTP_FILE_FAILURE.exec(error.message) : null
  if (missing?.[1] === '404' || missing?.[1] === '410') {
    return `${missing[2]} is no longer on Hugging Face. Pick another size or model.`
  }
  if (missing?.[1] === '401' || missing?.[1] === '403') {
    return `Hugging Face only shares ${missing[2]} with signed-in accounts. Pick another version of this model.`
  }
  if (error instanceof Error) return error.message
  if (typeof outer?.message === 'string') return outer.message
  return thrownValueMessage(error)
}

// A dropped connection, a reset socket or a busy server passes. Disk, integrity and other HTTP
// failures do not, so those still fail at once.
const TRANSIENT_CODES = new Set([
  ...NETWORK_UNAVAILABLE_CODES,
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
])
const TRANSIENT_MESSAGES = new Set(['fetch failed', 'terminated', 'socket hang up'])
/** What this file says for them. A failed download keeps only its message, and resumes by it. */
const SAVED_TRANSIENT_MESSAGES = new Set([
  NETWORK_UNAVAILABLE_MESSAGE,
  CONNECTION_LOST_MESSAGE,
  SERVER_BUSY_MESSAGE
])
const TRANSIENT_HTTP = /^HTTP (408|425|429|5\d\d) /

/** Whether a saved failure message names the network or a busy server, so the download can resume. */
export function isTransientDownloadFailure(message: string | undefined): boolean {
  return (
    message !== undefined &&
    (SAVED_TRANSIENT_MESSAGES.has(message) ||
      TRANSIENT_MESSAGES.has(message) ||
      TRANSIENT_HTTP.test(message))
  )
}

/** Whether a download failure is the network or server having a moment, worth waiting out. */
export function isTransientDownloadError(error: unknown): boolean {
  const code = errorCode(error)
  if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return true
  return isTransientDownloadFailure(error instanceof Error ? error.message : undefined)
}

/** What a download says while it waits to try again, on every screen that shows it. */
export function downloadWaitMessage(online: boolean): string {
  return online
    ? "The download server isn't answering. It keeps trying by itself."
    : 'Waiting for the internet. It carries on by itself.'
}

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000]
const RETRY_MAX_DELAY_MS = 60_000
/** How long one file keeps retrying without a single new byte before the download fails. */
export const DOWNLOAD_RETRY_BUDGET_MS = 10 * 60_000

/** How long one connection may go without a byte before it is dropped and resumed from the partial
 *  file. A stalled connection otherwise never errors, and waits out the whole retry budget. */
export const DOWNLOAD_STALL_MS = 30_000

/** The wait before retry number `attempt` (0-based): 5 s, 15 s, 30 s, then every minute. */
export function downloadRetryDelayMs(attempt: number): number {
  return RETRY_DELAYS_MS[attempt] ?? RETRY_MAX_DELAY_MS
}

/** When one download waits and tries again, and when it gives up: the rule every download follows. */
export function createDownloadRetry(isOnline: () => boolean): {
  /** Bytes arrived: the budget and the delays start again. */
  progressed: () => void
  /** How long to wait after `error` and what to say meanwhile, or null to give up. */
  next: (error: unknown) => { delayMs: number; attempt: number; waiting: string } | null
} {
  let lastProgressAt = Date.now()
  let attempts = 0
  return {
    progressed: () => {
      lastProgressAt = Date.now()
      attempts = 0
    },
    next: (error) => {
      // The computer can say it is online on Wi-Fi with no internet behind it.
      const online = isOnline() && !isNetworkUnavailable(error)
      // Time with no internet is not the download failing: only trying while online counts.
      if (!online) lastProgressAt = Date.now()
      const delayMs = downloadRetryDelayMs(attempts++)
      if (Date.now() + delayMs - lastProgressAt > DOWNLOAD_RETRY_BUDGET_MS) return null
      return { delayMs, attempt: attempts, waiting: downloadWaitMessage(online) }
    }
  }
}

/** Waits `ms`, or rejects with an AbortError as soon as `signal` aborts. */
export function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      clearTimeout(timer)
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}
