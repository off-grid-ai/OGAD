// What a model server's refusal means, decided once from its status and body.

import { requestFailure, type RequestFailureCode } from 'ogai-e'

/**
 * WHY a failure happened, decided by the only layer that can see it.
 *
 * - `unavailable` — the server is not answering: transport error, timeout, still loading a model.
 *   The same request may well succeed later.
 * - `overflow` — the request does not fit the loaded model's context window. Deterministic: the
 *   identical request can never succeed against this model.
 * - `rejected` — the server is up and refused this request (malformed body, uncompilable grammar).
 *   Also deterministic for this input.
 * - `device_fault` — the GPU failed while answering; recover without changing the model.
 * - `aborted` — the caller cancelled. Not a failure of the request at all.
 *
 * A caller must NOT re-derive this from the message text. Capture did exactly that, called every
 * refusal `capture-model-unavailable`, and retried a permanently broken request 32 times.
 */
export type ModelServerFailureKind =
  'unavailable' | 'overflow' | 'rejected' | 'aborted' | 'device_fault'

export class ModelServerError extends Error {
  readonly kind: ModelServerFailureKind
  readonly statusCode: number | undefined

  constructor(kind: ModelServerFailureKind, message: string, statusCode?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'ModelServerError'
    this.kind = kind
    this.statusCode = statusCode
  }
}

/** The server's own explanation of a non-200, unwrapped from its JSON envelope. */
function serverDetail(body: string): string {
  const raw = (body || '').trim()
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown } | null
    const m = j?.error?.message ?? j?.message
    if (typeof m === 'string' && m) return m
  } catch {
    /* non-JSON body — use the raw text */
  }
  return raw
}

/** What each cause OGAI-E names comes to here. Without words of ours the server's own stand. */
const CAUSES: Record<RequestFailureCode, { kind: ModelServerFailureKind; message?: string }> = {
  // Usually too many connectors at once: their tool schemas overflow the context window.
  too_long: {
    kind: 'overflow',
    message:
      'The request is larger than the model’s context window — usually too many connectors enabled at once. Disable some connectors, or raise the context window in Settings, then try again.'
  },
  tool_schema: {
    kind: 'rejected',
    message:
      'A connected tool’s schema couldn’t be turned into a valid grammar for the local model. Disable the most recently added connector and try again.'
  },
  unreadable: { kind: 'rejected' },
  gpu_fault: { kind: 'device_fault', message: 'The GPU stopped responding while answering.' }
}

/** A non-200 response as a durable reason plus an ACTIONABLE message. The bare status code alone is useless both to the
 *  user and to a retry policy. */
function classifyServerError(
  statusCode: number | undefined,
  body: string
): { kind: ModelServerFailureKind; message: string } {
  const detail = serverDetail(body)
  const cause = requestFailure(detail)
  if (cause) return { message: detail, ...CAUSES[cause] }
  // A 4xx means the server understood the request and refused it. Anything else — 502, 503, 504, a
  // bare 500 — is the server failing to service it, which is the definition of an outage.
  //
  // Deliberately generous: an outage misread as a refusal loses a frame permanently, while a
  // refusal misread as an outage costs at most the bounded retry budget. Before that budget
  // existed the generous reading was dangerous. Now it is the safe one.
  const refused = statusCode !== undefined && statusCode >= 400 && statusCode < 500
  const kind: ModelServerFailureKind = refused ? 'rejected' : 'unavailable'
  // Its own words when it gave any; the status is on the error for whoever needs it.
  return { kind, message: detail || `LLM Server Error: ${statusCode ?? '?'}` }
}

/** The typed rejection for a non-200 response, carrying the reason with the message. */
export function serverResponseError(
  statusCode: number | undefined,
  body: string
): ModelServerError {
  const { kind, message } = classifyServerError(statusCode, body)
  return new ModelServerError(kind, message, statusCode)
}
