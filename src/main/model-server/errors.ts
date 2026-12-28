// Pure error shaping for the gateway. No I/O. Extracted from model-server.ts so
// the OpenAI-style error body and the HTTP-status -> error-type mapping are
// unit-testable and defined once.

/** OpenAI-shaped error body. */
export function errBody(
  message: string,
  type = 'invalid_request_error'
): { error: { message: string; type: string } } {
  return { error: { message, type } }
}

/**
 * Map an arbitrary thrown value to a status + OpenAI error type + message.
 * A carried `.status` wins; otherwise 500. A carried `.suggested_model` is kept. A carried `.type` wins; otherwise it is derived from the status:
 * 501 -> not_installed, 502 -> upstream_error, 400 -> invalid_request_error,
 * everything else -> server_error.
 */
export function errMeta(e: unknown): {
  status: number
  type: string
  message: string
  suggested_model?: string
} {
  const status = (e as { status?: number } | undefined)?.status ?? 500
  const message = e instanceof Error ? e.message : String(e)
  const carried = (e as { type?: unknown } | undefined)?.type
  const type =
    typeof carried === 'string'
      ? carried
      : status === 501
        ? 'not_installed'
        : status === 502
          ? 'upstream_error'
          : status === 400
            ? 'invalid_request_error'
            : status === 429
              ? 'rate_limit_error'
              : 'server_error'
  const suggested = (e as { suggested_model?: unknown } | undefined)?.suggested_model
  return {
    status,
    type,
    message,
    ...(typeof suggested === 'string' && suggested ? { suggested_model: suggested } : {})
  }
}

/** The body for an error errMeta read: a model it names to download goes with it, as `suggested_model`. */
export function errBodyFor(meta: { type: string; message: string; suggested_model?: string }): {
  error: { message: string; type: string; suggested_model?: string }
} {
  const body: { error: { message: string; type: string; suggested_model?: string } } = errBody(
    meta.message,
    meta.type
  )
  if (meta.suggested_model) body.error.suggested_model = meta.suggested_model
  return body
}

/** What a client gets when it asks for something this computer has no model for yet. */
export function noModelInstalled(
  kind: 'chat' | 'image' | 'transcription',
  suggestion: string | null
): {
  status: 409
  body: { error: { message: string; type: string; suggested_model?: string } }
} {
  const pull = suggestion
    ? `Download one with POST /v1/models/pull {"id":"${suggestion}"} and follow it at GET /v1/models/pull/status?id=${encodeURIComponent(suggestion)}, then send this again.`
    : 'Download one from GET /v1/models/catalog with POST /v1/models/pull {"id":"<catalog id>"}, then send this again.'
  return {
    status: 409,
    body: {
      error: {
        message: `No ${kind} model is installed on this computer. ${pull}`,
        type: 'model_not_installed',
        ...(suggestion ? { suggested_model: suggestion } : {})
      }
    }
  }
}
