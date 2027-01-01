// What a model download says when it fails. When to wait and try again is OGAI-E's rule, the same for its engines.
import { downloadProblem } from 'ogai-e'

export {
  createDownloadRetry,
  isStorageCapacityError,
  isTransientDownloadError,
  isTransientDownloadFailure,
  NETWORK_UNAVAILABLE_MESSAGE,
  STORAGE_FULL_MESSAGE,
  waitUnlessAborted
} from 'ogai-e'

/** How long one connection may go without a byte before it is dropped and resumed from the partial
 *  file. A stalled connection otherwise never errors, and waits out the whole retry budget. */
export const DOWNLOAD_STALL_MS = 30_000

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
  const known = downloadProblem(error)
  if (known) return known
  const missing = error instanceof Error ? HTTP_FILE_FAILURE.exec(error.message) : null
  if (missing?.[1] === '404' || missing?.[1] === '410') {
    return `${missing[2]} is no longer on Hugging Face. Pick another size or model.`
  }
  if (missing?.[1] === '401' || missing?.[1] === '403') {
    return `Hugging Face only shares ${missing[2]} with signed-in accounts. Pick another version of this model.`
  }
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' ? message : thrownValueMessage(error)
}
