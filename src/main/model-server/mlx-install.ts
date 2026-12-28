// MLX is the one engine that ships as no program: our API builds it a Python environment of its own, from
// PyPI. The API may fetch nothing by itself, so it is allowed to only while a person's install runs.
import type { LemonadeHost } from './lemonade-host'

/** The API's words for what went wrong, from its reply or the last error in its progress stream. */
function installError(body: string): string | undefined {
  for (const line of body.split('\n').reverse()) {
    try {
      const { error } = JSON.parse(line.replace(/^data: ?/, '')) as {
        error?: string | { message?: string }
      }
      const said = typeof error === 'string' ? error : error?.message
      if (said) return said
    } catch {
      // Not every line is JSON.
    }
  }
  return undefined
}

/** The last percent in a piece of the API's progress stream ({"percent": 40} lines). */
export function installPercent(text: string): number | undefined {
  let percent: number | undefined
  for (const line of text.split('\n')) {
    try {
      const said = (JSON.parse(line.replace(/^data: ?/, '')) as { percent?: unknown }).percent
      if (typeof said === 'number' && Number.isFinite(said)) percent = said
    } catch {
      // Not every line is JSON.
    }
  }
  return percent
}

/** Installs MLX through the running API; `installed` says whether it is really there afterwards, and
 *  `progress` hears each percent the API reports. */
export async function installMlx(
  host: LemonadeHost,
  installed: () => boolean,
  progress: (percent: number) => void = () => {}
): Promise<void> {
  const post = async (route: string, body: object): Promise<Response> =>
    fetch(host.url + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.key}` },
      body: JSON.stringify(body)
    })
  const mayFetch = (yes: boolean): Promise<Response> =>
    post('/internal/set', { offline: !yes, no_fetch_executables: !yes })
  let said: string
  try {
    const allowed = await mayFetch(true)
    if (!allowed.ok) throw new Error('The engine would not start the download.')
    // Streamed: a plain reply comes only at the end, and a slow download would outlast the wait for it.
    const reply = await post('/api/v1/install', { recipe: 'mlx', backend: 'metal', stream: true })
    said = ''
    const decoder = new TextDecoder()
    let line = ''
    const reader = reply.body?.getReader()
    for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
      const text = decoder.decode(next.value, { stream: true })
      said += text
      // Only whole lines: a JSON line split across two chunks is read once it ends.
      const lines = (line + text).split('\n')
      line = lines.pop() ?? ''
      const percent = installPercent(lines.join('\n'))
      if (percent !== undefined) progress(percent)
    }
    said += decoder.decode()
  } finally {
    await mayFetch(false)
  }
  if (!installed()) throw new Error(installError(said) ?? 'MLX did not install.')
}
