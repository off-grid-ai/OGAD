// Cross-platform "kill an orphaned server still holding OUR port" helper. Three
// bundled servers (llama, whisper, sd) each spawned on a fixed port and each had a
// copy of this — llm.ts's was cross-platform, whisper-server/sd-server's were
// posix-only, so on Windows a crashed whisper/sd server was never reaped and held
// the port after a restart. Defined ONCE here (cross-platform), matched by process
// name so we only ever kill a server we recognize (the port is ours by convention,
// not reservation — never SIGKILL an unrelated app that happened to bind it).

import { execSync } from 'child_process'
import { existsSync } from 'fs'
import path from 'path'
import { installedPerformancePackBin } from './performance-pack'
import { binRoots, dataDir } from './runtime-env'

/** Absolute path to a system tool, preferring fixed unwriteable locations over a PATH
 *  lookup: a poisoned PATH must not let an attacker substitute the process-killing tools
 *  we shell out to (Sonar S4036). Falls back to the bare name only if none of the known
 *  absolute paths exist (unusual layout) so functionality is never lost. Exported for test. */
export function sysTool(
  name: 'netstat' | 'tasklist' | 'taskkill' | 'powershell' | 'lsof' | 'ps'
): string {
  const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const candidates: Record<string, string[]> = {
    netstat: [path.join(sys32, 'netstat.exe')],
    tasklist: [path.join(sys32, 'tasklist.exe')],
    taskkill: [path.join(sys32, 'taskkill.exe')],
    powershell: [path.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')],
    lsof: ['/usr/sbin/lsof', '/usr/bin/lsof'],
    ps: ['/bin/ps', '/usr/bin/ps']
  }
  for (const c of candidates[name] ?? []) {
    if (existsSync(c)) return c
  }
  return name
}

export interface PortReapResult {
  killed: number
  /** Recognized server PIDs owned by a DIFFERENT live parent process. */
  liveOwners: number[]
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Return a process's parent PID. An unknown parent is treated conservatively by callers: a
 * process we cannot prove orphaned must never be killed merely because it owns our usual port. */
function parentPid(pid: number): number | null {
  try {
    const output =
      process.platform === 'win32'
        ? execSync(
            `"${sysTool('powershell')}" -NoProfile -NonInteractive -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').ParentProcessId"`,
            { encoding: 'utf-8' }
          )
        : execSync(`"${sysTool('ps')}" -p ${pid} -o ppid=`, { encoding: 'utf-8' })
    const parsed = Number(output.trim())
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null
  } catch {
    return null
  }
}

/** A process that adopts orphans rather than owning them. On Linux desktops a dead app's children
 *  are re-parented to the user's `systemd --user` (a subreaper), not PID 1, so "the parent is
 *  alive" does not mean "something still owns this engine". */
function isOrphanAdopter(pid: number): boolean {
  if (pid <= 1) return true
  if (process.platform === 'win32') return false
  try {
    const name = execSync(`"${sysTool('ps')}" -p ${pid} -o comm=`, { encoding: 'utf-8' }).trim()
    return /^(?:systemd|init|launchd)$/.test(path.basename(name))
  } catch {
    return false
  }
}

/** The folders this app's engines run from: updated engines in the profile, the performance pack
 *  (installed, even before this run activates it) and the bundled ones. */
function appEngineRoots(): string[] {
  const pack = installedPerformancePackBin()
  return [path.join(dataDir(), 'engines'), ...(pack ? [pack] : []), ...binRoots()]
}

/** True when `command` (a full `ps` command line) runs a binary from one of `roots`: the evidence
 *  that a process was started by this app, not merely named like one of its engines. */
export function startedFromAppEngines(
  command: string,
  roots: readonly string[] = appEngineRoots()
): boolean {
  return roots.some((root) => command.startsWith(path.resolve(root) + path.sep))
}

function isOwnedByAnotherLiveProcess(pid: number, command: string): boolean {
  const ownerPid = parentPid(pid)
  if (ownerPid === null) return true
  if (ownerPid === process.pid || ownerPid <= 1) return false
  // `systemd --user` adopts a dead app's engines, but it also runs servers a person set up
  // themselves (a service's /opt/llama/llama-server). Only an engine started from this app's own
  // folders counts as adopted; anything else under it is left alone.
  if (isOrphanAdopter(ownerPid) && startedFromAppEngines(command)) return false
  return processIsAlive(ownerPid)
}

/** Kill every orphaned engine of ours, whatever port it holds. A crashed or force-quit app leaves
 *  its llama/sd/whisper servers running; one that had fallen back to another port (say 8440) is
 *  never found by the per-port reap and holds its GPU memory until reboot. `ours` receives the
 *  full command line and must match only binaries this app ships or installed. Engines owned by
 *  a live process (another running Off Grid AI) are left alone. macOS and Linux; on Windows an
 *  orphan's parent is gone, so the per-port reap already reclaims it. */
export function reapOrphanEngines(ours: (command: string) => boolean): number {
  if (process.platform === 'win32') return 0
  let killed = 0
  let rows: string[] = []
  try {
    rows = execSync(`"${sysTool('ps')}" -A -o pid= -o ppid= -o command=`, {
      encoding: 'utf-8',
      maxBuffer: 16 * 1024 * 1024
    }).split('\n')
  } catch {
    return 0
  }
  for (const row of rows) {
    const [pidText = '', ppidText = '', ...rest] = row.trim().split(/\s+/)
    const pid = Number(pidText)
    const ppid = Number(ppidText)
    const command = rest.join(' ')
    if (!/^\d+$/.test(pidText) || !/^\d+$/.test(ppidText) || !command) continue
    if (pid === process.pid || !ours(command)) continue
    if (ppid === process.pid || !isOrphanAdopter(ppid)) continue
    try {
      process.kill(pid, 'SIGKILL')
      killed++
      console.log(`[orphan] killed orphaned engine ${pid}: ${command.slice(0, 120)}`)
    } catch {
      /* gone */
    }
  }
  return killed
}

/** Parse `netstat -ano -p tcp` output for the PIDs LISTENING on `port`. Handles both
 *  IPv4 (`127.0.0.1:8439`) and IPv6 (`[::]:8439`, `[::1]:8439`) local-address rows: the
 *  pattern anchors the captured port to the LISTENING+PID tail, so the leftmost full match
 *  is always the local port (never the `:1` inside `::1`, nor the foreign `:0`). Exported
 *  for the regression test — the win32 branch itself can't run in-process. */
export function parseWindowsListenerPids(netstatOutput: string, port: number): string[] {
  const pids = new Set<string>()
  for (const line of netstatOutput.split(/\r?\n/)) {
    // "  TCP    127.0.0.1:8439   0.0.0.0:0   LISTENING   12345"
    // "  TCP    [::1]:8439       [::]:0      LISTENING   12345"
    const m = line.match(/:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i)
    if (m && m[1] === String(port) && m[2]) pids.add(m[2])
  }
  return [...pids]
}

/** Kill any process holding `port` that `matches` (a crashed/previous instance of one
 *  of our servers). Cross-platform: netstat/tasklist/taskkill on Windows, lsof/ps on
 *  macOS+Linux. `matches` receives the process command line (posix `ps`, full path) or
 *  image name (win32 `tasklist`) — the caller decides how strict to be per platform, so
 *  the port is only ever reclaimed from a server we recognize, never an unrelated app.
 *  A recognized process is only reaped when its parent is gone (a true orphan) or it belongs to
 *  this process (an intentional replacement). A server owned by another live app is preserved
 *  and reported to the caller. `label` is only for logging; missing tools and empty ports are
 *  conservative no-ops. */
export function reapOrphanProcessesOnPort(
  port: number,
  matches: (procInfo: string) => boolean,
  label = 'server'
): PortReapResult {
  let killed = 0
  const liveOwners = new Set<number>()
  try {
    if (process.platform === 'win32') {
      const pids = parseWindowsListenerPids(
        execSync(`"${sysTool('netstat')}" -ano -p tcp`, { encoding: 'utf-8' }),
        port
      )
      for (const pid of pids) {
        let img = ''
        try {
          img = execSync(`"${sysTool('tasklist')}" /FI "PID eq ${pid}" /FO CSV /NH`, {
            encoding: 'utf-8'
          })
        } catch {
          continue /* gone */
        }
        if (!matches(img)) {
          console.warn(`[orphan] port ${port} held by non-${label} PID ${pid} — leaving it alone`)
          continue
        }
        if (isOwnedByAnotherLiveProcess(Number(pid), img)) {
          liveOwners.add(Number(pid))
          console.warn(
            `[orphan] port ${port} belongs to a live ${label} owner (PID ${pid}) - leaving it alone`
          )
          continue
        }
        try {
          execSync(`"${sysTool('taskkill')}" /PID ${pid} /F /T`, { stdio: 'ignore' })
          killed++
          console.log(`[orphan] killed orphaned ${label} ${pid} on port ${port}`)
        } catch {
          /* gone */
        }
      }
    } else {
      const pids = execSync(`"${sysTool('lsof')}" -ti tcp:${port}`, { encoding: 'utf-8' })
        .trim()
        .split('\n')
        .filter(Boolean)
      for (const pid of pids) {
        let cmd = ''
        try {
          cmd = execSync(`"${sysTool('ps')}" -p ${pid} -o command=`, { encoding: 'utf-8' }).trim()
        } catch {
          continue /* already gone */
        }
        if (!matches(cmd)) {
          console.warn(
            `[orphan] port ${port} held by non-${label} process ${pid} (${cmd.slice(0, 80)}) — leaving it alone`
          )
          continue
        }
        if (isOwnedByAnotherLiveProcess(Number(pid), cmd)) {
          liveOwners.add(Number(pid))
          console.warn(
            `[orphan] port ${port} belongs to a live ${label} owner (PID ${pid}) - leaving it alone`
          )
          continue
        }
        try {
          process.kill(Number(pid), 'SIGKILL')
          killed++
          console.log(`[orphan] killed orphaned ${label} ${pid} on port ${port}`)
        } catch {
          /* gone */
        }
      }
    }
  } catch {
    /* nothing on the port */
  }
  return { killed, liveOwners: [...liveOwners] }
}

const ENGINE_BINARY = /[\\/](?:llama-server|sd-server|whisper-server)(?:\.exe)?(?:\s|$)/

/** The startup sweep: orphaned llama/sd/whisper servers started from this app's engine folders.
 *  It runs before the performance pack is activated, so the installed pack is read directly. */
export function reapOrphanedAppEngines(): number {
  const roots = appEngineRoots()
  return reapOrphanEngines(
    (command) => ENGINE_BINARY.test(command) && startedFromAppEngines(command, roots)
  )
}

/** Backward-compatible count-only surface for resident runtimes that only need stale cleanup. */
export function killOrphansOnPort(
  port: number,
  matches: (procInfo: string) => boolean,
  label = 'server'
): number {
  return reapOrphanProcessesOnPort(port, matches, label).killed
}
