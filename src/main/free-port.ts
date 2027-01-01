// Gradual-increment free-port fallback for the loopback services (llama-server, gateway, media).
// The ports in shared/ports.ts are PREFERRED, not mandatory: if another app owns one (LM Studio on
// :8439, a second Off Grid AI Desktop instance, anything else), we must not fight over it or dead-end — we scan
// upward (+1, +2, …) for the first free port and bind there. The candidate math is pure (unit-
// tested); the socket probe is injected so selection is testable without real sockets.

import fs from 'node:fs'
import net from 'node:net'
import { ISOLATED_PORT_OFFSET } from '../shared/ports'

/** Ordered ports to try: `preferred`, then +1, +2, … Pure. Clamped to the valid TCP range. */
export function portCandidates(preferred: number, maxTries = 20): number[] {
  const out: number[] = []
  for (let i = 0; i < Math.max(1, maxTries); i++) {
    const p = preferred + i
    if (p > 65535) break
    out.push(p)
  }
  return out
}

/** True if `port` can be bound on `host` right now (nothing else is listening). Real socket probe:
 *  bind, then release. Resolves false on EADDRINUSE / any bind error. */
export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    try {
      srv.listen(port, host)
    } catch {
      resolve(false)
    }
  })
}

const TIME_WAIT = '06'

/** Linux: a port whose last connection closed within the past minute. Node can still listen on it, but the
 *  picture and dictation servers (cpp-httplib, SO_REUSEPORT) cannot: they exit as they start. */
function justUsed(port: number): boolean {
  if (process.platform !== 'linux') return false
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, '0')}`
  return ['/proc/net/tcp', '/proc/net/tcp6'].some((file) => {
    try {
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .some((line) => {
          const [, local, , state] = line.trim().split(/\s+/)
          return state === TIME_WAIT && Boolean(local?.endsWith(suffix))
        })
    } catch {
      return false
    }
  })
}

/** Whether a bundled picture or dictation server can start on `port`: free, and not still closing. */
export async function engineCanListen(port: number): Promise<boolean> {
  return !justUsed(port) && (await isPortFree(port))
}

/** The port a service prefers. `override` (an env var) moves it only in an unpackaged build, so dev
 *  and e2e lanes running side by side can each take their own; a packaged app keeps `fixed`.
 *  An unpackaged build on a throwaway profile (OFFGRID_USER_DATA) with no override starts
 *  ISOLATED_PORT_OFFSET above `fixed`: `fixed` belongs to the person's own app, and a test copy
 *  holding it answers the browser extension and phones in its place. Pure. */
export function preferredPort(
  fixed: number,
  override: string | undefined,
  packaged: boolean,
  isolatedProfile = false
): number {
  if (packaged) return fixed
  const port = Number(override)
  if (Number.isInteger(port) && port > 0 && port <= 65535) return port
  return isolatedProfile ? fixed + ISOLATED_PORT_OFFSET : fixed
}

/** True when this run uses a throwaway profile instead of the person's own. */
export function onIsolatedProfile(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.OFFGRID_USER_DATA)
}

/** True if `port` is free on every one of `hosts`. A server listening on every interface (0.0.0.0)
 *  can still bind a port that another process holds on 127.0.0.1 alone, and then loopback clients
 *  reach that other process instead: so a port counts as free only when loopback is free too. */
export async function isPortFreeOnAll(port: number, hosts: readonly string[]): Promise<boolean> {
  for (const host of hosts) if (!(await isPortFree(port, host))) return false
  return true
}

/**
 * The first free port at or after `preferred`, scanning upward in single steps. Returns null if none
 * in the window is free (caller decides whether to surface a conflict). `isFree` is injected so the
 * increment/selection logic is unit-tested without opening sockets.
 */
export async function pickFreePort(
  preferred: number,
  isFree: (port: number) => Promise<boolean> = (p) => isPortFree(p),
  maxTries = 20
): Promise<number | null> {
  for (const port of portCandidates(preferred, maxTries)) {
    if (await isFree(port)) {
      return port
    }
  }
  return null
}

/**
 * Listen on `port`, which was free when it was looked up. Another program can take it before we listen: then
 * listen on what `next` finds after it, until one holds or there is none. Returns the port that holds.
 */
export async function listenPastTaken(
  port: number,
  listen: (port: number) => Promise<void>,
  next: (from: number) => Promise<number | null>
): Promise<number> {
  for (let candidate = port; ;) {
    try {
      await listen(candidate)
      return candidate
    } catch (error) {
      const taken = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      const free = taken ? await next(candidate + 1) : null
      if (free === null) throw error
      candidate = free
    }
  }
}
