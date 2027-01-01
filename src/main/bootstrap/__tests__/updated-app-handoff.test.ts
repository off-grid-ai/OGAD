/**
 * The app an update starts waits for the app that installed it to exit before it opens the profile.
 *
 * electron-updater's AppImage install spawns the new app and only then quits the running one. On 29 Dec
 * that overlap left two copies on one profile and Chromium recreated Local Storage. Real processes: a
 * process stands in for the quitting app, and the waits are measured against its real exit.
 */
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  UPDATED_FROM_PID_ENV,
  awaitPreviousAppExit,
  handOverToUpdatedApp,
  isProcessAlive,
  updatedAppIsStarting,
  waitForProcessExit
} from '../updated-app-handoff'

const started: number[] = []

/**
 * A process that stays alive for `seconds`, like an app still quitting. Started through a shell that
 * exits at once, so it is not this test's child: like the real previous app, nothing here has to reap it.
 */
function quittingApp(seconds: number): number {
  const script = `setTimeout(() => {}, ${seconds * 1000})`
  const pid = Number(
    execFileSync('sh', ['-c', `"$0" -e "$1" >/dev/null 2>&1 & echo $!`, process.execPath, script], {
      encoding: 'utf8'
    }).trim()
  )
  started.push(pid)
  return pid
}

afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

describe('starting after an update', () => {
  it('knows that an update will open the new app by itself', () => {
    const env: NodeJS.ProcessEnv = {}
    expect(updatedAppIsStarting(env)).toBe(false)
    handOverToUpdatedApp(env)
    expect(updatedAppIsStarting(env)).toBe(true)
  })

  it('the installing app names itself for the app it starts', () => {
    const env: NodeJS.ProcessEnv = {}
    handOverToUpdatedApp(env)
    expect(env[UPDATED_FROM_PID_ENV]).toBe(String(process.pid))
  })

  it('waits until the previous app has exited, then reads the hand-over only once', () => {
    const pid = quittingApp(1)
    const env: NodeJS.ProcessEnv = { [UPDATED_FROM_PID_ENV]: String(pid) }
    const begin = Date.now()
    awaitPreviousAppExit(env, 10_000)
    expect(isProcessAlive(pid)).toBe(false)
    expect(Date.now() - begin).toBeGreaterThanOrEqual(700)
    expect(Date.now() - begin).toBeLessThan(5_000)
    expect(env[UPDATED_FROM_PID_ENV]).toBeUndefined()
  })

  it('starts anyway when the previous app never exits, after the time allowed', () => {
    const pid = quittingApp(60)
    const begin = Date.now()
    expect(waitForProcessExit(pid, 400)).toBe(false)
    expect(Date.now() - begin).toBeLessThan(2_000)
    expect(isProcessAlive(pid)).toBe(true)
  })

  it('does not wait on an ordinary launch or on a hand-over that names no other process', () => {
    const begin = Date.now()
    awaitPreviousAppExit({}, 10_000)
    awaitPreviousAppExit({ [UPDATED_FROM_PID_ENV]: String(process.pid) }, 10_000)
    awaitPreviousAppExit({ [UPDATED_FROM_PID_ENV]: 'not-a-pid' }, 10_000)
    expect(Date.now() - begin).toBeLessThan(500)
  })
})
