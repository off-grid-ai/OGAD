import type { EngineRanOn } from '@offgrid/models'

/** Where a reply without a JSON body ran, once the engine has said so; nothing is claimed before that. */
export function ranHeaders(ran: EngineRanOn): Record<string, string> {
  if (ran.device === 'unknown') return {}
  const moved = ran.fallback_from[0]
  return {
    'x-ogai-ran-runtime': ran.runtime,
    'x-ogai-ran-device': ran.device,
    ...(ran.build ? { 'x-ogai-ran-build': ran.build } : {}),
    ...(moved
      ? {
          'x-ogai-fallback-from': `${moved.runtime}/${moved.device}`,
          'x-ogai-fallback-reason': headerText(moved.reason)
        }
      : {})
  }
}

/** A reason as a header value: printable ASCII only, so any HTTP stack carries it. */
function headerText(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?')
}
