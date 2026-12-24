import type http from 'node:http'
import {
  engineRanOn,
  type EngineRanOn,
  type EngineType,
  type LemonadeSystemInfo,
  type RouteStep
} from '@offgrid/models'

/** Lemonade (a second desktop host, run offline on our own engine builds): where to reach it. */
export interface LemonadeHost {
  url: string
}

/** Lemonade's OpenAI-style route for each type it serves through /v1/run. */
const LEMONADE_ROUTES: Partial<Record<EngineType, string>> = {
  chat: '/api/v1/chat/completions',
  embed: '/api/v1/embeddings',
  image: '/api/v1/images/generations',
  stt: '/api/v1/audio/transcriptions',
  video: '/api/v1/videos'
}

const VIDEO_POLL_MS = 1_000

/** A request body ready to send: JSON, or the multipart form a transcription needs. */
export interface LemonadeBody {
  body: string | Uint8Array<ArrayBuffer>
  contentType: string
}

/** Lemonade answers a video with a job; wait for it, then return the finished job with a link to the clip. */
async function finishedVideo(host: LemonadeHost, submitted: Response): Promise<Response> {
  if (!submitted.ok) return submitted
  const { id } = (await submitted.json()) as { id: string }
  const url = `${host.url}${LEMONADE_ROUTES.video}/${id}`
  for (;;) {
    const res = await fetch(url)
    if (!res.ok) return res
    const job = (await res.json()) as { status?: string }
    if (job.status !== 'queued' && job.status !== 'running') {
      const done = job.status === 'completed'
      return Response.json(
        { object: 'video', ...job, ...(done ? { url: `${url}/content` } : {}) },
        { status: done ? 200 : 500 }
      )
    }
    await new Promise((resolve) => setTimeout(resolve, VIDEO_POLL_MS))
  }
}

/** Lemonade's own probe of what it can run here; undefined when it is not running. */
export async function lemonadeInfo(host: LemonadeHost): Promise<LemonadeSystemInfo | undefined> {
  try {
    const res = await fetch(`${host.url}/api/v1/system-info`)
    if (!res.ok) return undefined
    const info = (await res.json()) as LemonadeSystemInfo
    // Its config decides which backend a recipe really runs on; without it every installed one looks usable.
    const config = await fetch(`${host.url}/internal/config`).then(
      (r) => (r.ok ? (r.json() as Promise<Record<string, unknown>>) : undefined),
      () => undefined
    )
    return config ? { ...info, config } : info
  } catch {
    return undefined
  }
}

interface LoadedModel {
  model_name?: string
  recipe?: string
  recipe_options?: Record<string, unknown>
}

/** The backend Lemonade loaded `model` on, from its health report (e.g. llamacpp_backend: "cuda"). */
async function loadedBackend(host: LemonadeHost, model: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${host.url}/api/v1/health`)
    const health = (await res.json()) as { all_models_loaded?: LoadedModel[] }
    const loaded = health.all_models_loaded?.find((entry) => entry.model_name === model)
    const backend = loaded?.recipe && loaded.recipe_options?.[`${loaded.recipe}_backend`]
    return typeof backend === 'string' ? backend : undefined
  } catch {
    return undefined
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * Run one planned step on Lemonade and say where it ran, from Lemonade's own health report. A pinned request
 * that Lemonade put on another device is refused, as on our own engines.
 */
export async function runOnLemonade(
  host: LemonadeHost,
  step: RouteStep,
  type: EngineType,
  model: string,
  request: LemonadeBody,
  pinned: boolean,
  res: http.ServerResponse
): Promise<void> {
  const route = LEMONADE_ROUTES[type]
  if (!route) {
    send(res, 501, {
      error: {
        message: `Lemonade does not serve ${type} through /v1/run yet.`,
        type: 'invalid_request_error'
      }
    })
    return
  }
  let upstream: Response
  try {
    upstream = await fetch(`${host.url}${route}`, {
      method: 'POST',
      headers: { 'content-type': request.contentType },
      body: request.body
    })
    if (type === 'video') upstream = await finishedVideo(host, upstream)
  } catch (error) {
    send(res, 502, {
      error: {
        message: `Lemonade did not answer: ${(error as Error).message}`,
        type: 'engine_unavailable'
      }
    })
    return
  }
  const text = await upstream.text()
  let body: Record<string, unknown>
  try {
    body = JSON.parse(text) as Record<string, unknown>
  } catch {
    body = { raw: text }
  }
  const backend = await loadedBackend(host, model)
  const ranOn: EngineRanOn = engineRanOn(step, backend, undefined, 'lemonade')
  if (pinned && upstream.ok && ranOn.fallback_from.length) {
    send(res, 409, {
      error: {
        message: `Pinned to Lemonade on ${step.device}, but Lemonade ran it on ${ranOn.device}.`,
        type: 'engine_pin_not_met'
      },
      ran_on: ranOn
    })
    return
  }
  send(res, upstream.status, { ...body, ran_on: ranOn })
}
