// The updater starts the new app before the old one has quit: electron-updater's AppImage install spawns
// the new AppImage, then quits the running one. For those seconds two copies share one profile; on
// 29 Dec Chromium recreated Local Storage that way, and both copies could write memories.db. So the old
// app names itself in the environment it hands the new one, and the new one waits, before anything
// opens the profile, until that process is gone.

/** Set by the running app just before it installs an update; read once by the app that starts after. */
export const UPDATED_FROM_PID_ENV = 'OFFGRID_UPDATED_FROM_PID'

/** Longest wait for the previous app to finish quitting before starting anyway. */
export const PREVIOUS_APP_EXIT_TIMEOUT_MS = 30_000

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Block until the process exits or the time is up. True when it exited. */
export function waitForProcessExit(pid: number, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs
  const pause = new Int32Array(new SharedArrayBuffer(4))
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) return false
    Atomics.wait(pause, 0, 0, 50)
  }
  return true
}

/** Called by the app that is about to quit and install: the app it starts waits for this process. */
export function handOverToUpdatedApp(env: NodeJS.ProcessEnv = process.env): void {
  env[UPDATED_FROM_PID_ENV] = String(process.pid)
}

/** Whether this app is quitting for an update, which opens the new app by itself. */
export function updatedAppIsStarting(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[UPDATED_FROM_PID_ENV] === String(process.pid)
}

/** Called first thing by a starting app: wait out the app that installed this update. */
export function awaitPreviousAppExit(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = PREVIOUS_APP_EXIT_TIMEOUT_MS
): void {
  const raw = env[UPDATED_FROM_PID_ENV]
  if (raw === undefined) return
  // Read once: a later launch from this app (a helper, a relaunch) must not wait again.
  delete env[UPDATED_FROM_PID_ENV]
  const pid = Number(raw)
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return
  if (!waitForProcessExit(pid, timeoutMs)) {
    console.warn(`[update] the previous app (pid ${pid}) is still running; starting anyway`)
  }
}
