// Runs one shell command for the assistant: in a granted folder, inside the sandbox, with a
// clean environment. Output streams to whoever follows the run; nothing cuts a run short, and
// Stop ends the whole process tree. A run that waits for a password or a yes/no is stopped and
// handed back to the person instead of guessed at.

import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import { asksForInput } from '@offgrid/workspace'
import { hideBlockedOnly, sandboxStatus, wrapInSandbox } from './sandbox'
import { blockedFolders } from './settings'

export interface RunResult {
  runId: string
  exitCode: number | null
  signal: string | null
  /** Head and tail kept; the middle of very long output is dropped. */
  output: string
  stopped: boolean
  /** Stopped because it asked for keyboard input. */
  neededInput: boolean
  sandboxed: boolean
  durationMs: number
}

interface Run {
  id: string
  command: string
  cwd: string
  child: ChildProcess
  head: string
  tail: string
  dropped: number
  startedAt: number
  stopped: boolean
  neededInput: boolean
  sandboxed: boolean
  listeners: Set<(chunk: string) => void>
  done: Promise<RunResult>
  /** The shell may exit while something it started still runs and holds the output open: the
   *  run is over only when its output closes. */
  closed: boolean
  /** Ends the run now, even if a leftover child still holds its output open. */
  end?: () => void
}

const HEAD = 64 * 1024
const TAIL = 192 * 1024
const runs = new Map<string, Run>()

/** Secrets stay out of commands the assistant runs. */
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|SESSION|COOKIE|AUTH)/i

let shellEnv: Promise<NodeJS.ProcessEnv> | null = null

/** The person's login-shell environment, read once: an app started from the Dock or a launcher
 *  has a bare PATH, so `npm`, `brew` or `nvm` tools would not be found. */
function loginShellEnv(): Promise<NodeJS.ProcessEnv> {
  shellEnv ??= new Promise((resolve) => {
    if (process.platform === 'win32') return resolve(process.env)
    const shell = process.env.SHELL || '/bin/bash'
    const marker = '__OFFGRID_ENV__'
    execFile(
      shell,
      ['-ilc', `printf '${marker}'; env -0`],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error || !stdout.includes(marker)) return resolve(process.env)
        const env: NodeJS.ProcessEnv = {}
        for (const pair of stdout.slice(stdout.indexOf(marker) + marker.length).split('\0')) {
          const eq = pair.indexOf('=')
          if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1)
        }
        resolve(env.PATH ? env : process.env)
      }
    )
  })
  return shellEnv
}

async function commandEnv(): Promise<NodeJS.ProcessEnv> {
  const base = await loginShellEnv()
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (
      v === undefined ||
      SECRET_NAME.test(k) ||
      k.startsWith('ELECTRON_') ||
      k.startsWith('OFFGRID_')
    )
      continue
    env[k] = v
  }
  return {
    ...env,
    TERM: 'dumb',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    DEBIAN_FRONTEND: 'noninteractive'
  }
}

function shellFor(command: string): { file: string; args: string[]; name: string } {
  if (process.platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      name: 'PowerShell'
    }
  }
  const file = process.env.SHELL || '/bin/bash'
  return { file, args: ['-c', command], name: file.slice(file.lastIndexOf('/') + 1) }
}

/** The shell commands run in, named for the model's system hint. */
export function shellName(): string {
  return shellFor('').name
}

function append(run: Run, chunk: string): void {
  if (run.head.length < HEAD) {
    const room = HEAD - run.head.length
    run.head += chunk.slice(0, room)
    chunk = chunk.slice(room)
  }
  if (chunk) {
    run.tail += chunk
    if (run.tail.length > TAIL) {
      run.dropped += run.tail.length - TAIL
      run.tail = run.tail.slice(-TAIL)
    }
  }
}

function fullOutput(run: Run): string {
  return run.dropped
    ? `${run.head}\n… ${run.dropped} characters not kept …\n${run.tail}`
    : run.head + run.tail
}

function killTree(child: ChildProcess, isClosed: () => boolean): void {
  if (!child.pid || isClosed()) return
  if (process.platform === 'win32') {
    // The system's own taskkill, never one found on PATH.
    const taskkill = win32.join(
      process.env.SystemRoot ?? String.raw`C:\Windows`,
      'System32',
      'taskkill.exe'
    )
    execFile(taskkill, ['/pid', String(child.pid), '/T', '/F'], () => undefined)
    return
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
  setTimeout(() => {
    if (!isClosed() && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
  }, 3000).unref()
}

export interface StartOptions {
  cwd: string
  /** Granted folders: the sandbox's writable set. */
  folders: readonly string[]
  network: boolean
  sandbox: boolean
  /** Stop pressed while the launch is being prepared: cancelLaunch(key) keeps it from starting. */
  launchKey?: string
}

const cancelledLaunches = new Set<string>()

/** Stop arrived before the command started: its launch, if still being prepared, is abandoned. */
export function cancelLaunch(key: string): void {
  cancelledLaunches.add(key)
}

export function forgetLaunch(key: string): void {
  cancelledLaunches.delete(key)
}

/** Start a command. Returns at once; follow it with onRunOutput and waitForRun. */
export async function startRun(
  command: string,
  options: StartOptions
): Promise<{ runId: string; sandboxed: boolean }> {
  const shell = shellFor(command)
  const status = await sandboxStatus()
  // Without the sandbox (Allow everything) the never-look-in folders are still hidden where the
  // OS sandbox can do that; nothing else is limited.
  const plan = options.sandbox
    ? wrapInSandbox(
        status,
        shell.file,
        shell.args,
        options.folders,
        options.network,
        blockedFolders()
      )
    : hideBlockedOnly(status, shell.file, shell.args, blockedFolders())
  const env = await commandEnv()
  if (options.launchKey && cancelledLaunches.has(options.launchKey))
    throw new Error('Stopped by the user before this ran.')
  const child = spawn(plan?.file ?? shell.file, plan?.args ?? shell.args, {
    cwd: options.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true
  })
  const id = randomUUID()
  let resolveDone!: (r: RunResult) => void
  const run: Run = {
    id,
    command,
    cwd: options.cwd,
    child,
    head: '',
    tail: '',
    dropped: 0,
    startedAt: Date.now(),
    stopped: false,
    neededInput: false,
    sandboxed: options.sandbox && !!plan,
    listeners: new Set(),
    done: new Promise((r) => (resolveDone = r)),
    closed: false
  }
  const isClosed = (): boolean => run.closed
  runs.set(id, run)
  let recent = ''
  let inputTimer: NodeJS.Timeout | null = null
  const onData = (buf: Buffer): void => {
    const chunk = buf.toString('utf8')
    append(run, chunk)
    recent = (recent + chunk).slice(-400)
    for (const l of run.listeners) l(chunk)
    // A prompt that sits unanswered for two seconds wants a person.
    if (inputTimer) clearTimeout(inputTimer)
    if (asksForInput(recent)) {
      inputTimer = setTimeout(() => {
        run.neededInput = true
        run.stopped = true
        killTree(child, isClosed)
      }, 2000)
    }
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const finish = (exitCode: number | null, signal: string | null): void => {
    if (run.closed) return
    run.closed = true
    if (inputTimer) clearTimeout(inputTimer)
    resolveDone({
      runId: id,
      exitCode,
      signal,
      output: fullOutput(run),
      stopped: run.stopped,
      neededInput: run.neededInput,
      sandboxed: run.sandboxed,
      durationMs: Date.now() - run.startedAt
    })
    // Keep a finished run briefly so a late follower still gets its result.
    setTimeout(() => runs.delete(id), 60 * 60 * 1000).unref()
  }
  child.once('error', (error) => {
    append(run, `\n${error.message}\n`)
    finish(null, null)
  })
  child.once('close', (code, signal) => finish(code, signal))
  run.end = () => {
    child.stdout.destroy()
    child.stderr.destroy()
    finish(child.exitCode, child.signalCode ?? 'SIGKILL')
  }
  return { runId: id, sandboxed: run.sandboxed }
}

export function onRunOutput(runId: string, listener: (chunk: string) => void): () => void {
  const run = runs.get(runId)
  if (!run) return () => undefined
  run.listeners.add(listener)
  return () => run.listeners.delete(listener)
}

export function waitForRun(runId: string): Promise<RunResult> | undefined {
  return runs.get(runId)?.done
}

/** Stop a run and everything it started. True when there was a live run to stop. */
const STOP_GRACE_MS = 5000

export function stopRun(runId: string): boolean {
  const run = runs.get(runId)
  if (!run || run.closed) return false
  run.stopped = true
  killTree(run.child, () => run.closed)
  // Stop always ends the run: if something it started (out of reach on Windows once its shell
  // has exited) still holds the output open, the run is closed without waiting for it.
  setTimeout(() => run.end?.(), STOP_GRACE_MS).unref()
  return true
}

export function liveRunIds(): string[] {
  return [...runs.values()].filter((r) => !r.closed).map((r) => r.id)
}
