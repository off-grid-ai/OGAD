/** Right Suite's server. */
export const RIGHT_SUITE_URL = 'https://www.rightsuite.co/api/mcp'

/** Catalog services you call, which hold no mail, notes or other data of yours to remember. */
const CALLED_SERVICES: readonly string[] = [RIGHT_SUITE_URL]

const host = (url: string): string => {
  try {
    return new URL(url).host.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** Whether a connector's address is a service you only call. Matched by address, so a connection
 *  made before this rule is covered without signing in again. */
export function isCalledService(url: string | null | undefined): boolean {
  const own = host(url ?? '')
  return own !== '' && CALLED_SERVICES.some((service) => host(service) === own)
}
