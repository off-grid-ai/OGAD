// The command sandbox's promise: a command writes only in its folders, never sees the
// never-look-in folders, cannot rewrite git's run-later files, and stays offline unless allowed.
// The real-sandbox cases run wherever the OS sandbox can start (bubblewrap on Linux, Seatbelt on
// macOS); the plan cases hold everywhere.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sandboxStatus, wrapInSandbox, type SandboxStatus } from '../sandbox'

// Outside the temp folder on purpose: temp is writable inside the sandbox.
const root = mkdtempSync(path.join(process.cwd(), '.sandbox-test-'))
const folder = path.join(root, 'work')
const outside = path.join(root, 'outside')
const secret = path.join(root, 'secret')

beforeAll(() => {
  mkdirSync(path.join(folder, '.git', 'hooks'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(secret, { recursive: true })
  writeFileSync(path.join(secret, 'key.txt'), 'private')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

function run(status: SandboxStatus, script: string, network = false): string {
  const plan = wrapInSandbox(status, '/bin/sh', ['-c', script], [folder], network, [secret])
  if (!plan) throw new Error('no sandbox plan')
  const out = spawnSync(plan.file, plan.args, { cwd: folder, encoding: 'utf8' })
  return `${out.stdout}${out.stderr}`
}

describe('the sandbox plan', () => {
  const bwrap: SandboxStatus = { kind: 'bubblewrap', available: true, detail: '' }
  const seatbelt: SandboxStatus = { kind: 'seatbelt', available: true, detail: '' }
  const argsOf = (status: SandboxStatus, network: boolean): string[] =>
    wrapInSandbox(status, '/bin/sh', ['-c', 'true'], [folder], network, [secret])!.args

  it('is offline unless the network is allowed', () => {
    expect(argsOf(bwrap, false)).toContain('--unshare-net')
    expect(argsOf(bwrap, true)).not.toContain('--unshare-net')
    expect(argsOf(seatbelt, false).join(' ')).toContain('(deny network-outbound')
    expect(argsOf(seatbelt, true).join(' ')).not.toContain('(deny network-outbound')
  })

  it('covers never-look-in folders and keeps git hooks read-only', () => {
    const linux = argsOf(bwrap, false)
    expect(linux[linux.indexOf(secret) - 1]).toBe('--tmpfs')
    expect(linux).toContain(path.join(folder, '.git', 'hooks'))
    const mac = argsOf(seatbelt, false).join(' ')
    expect(mac).toContain(`(deny file-read* file-write* (subpath "${secret}"))`)
    expect(mac).toContain(`(deny file-write* (subpath "${path.join(folder, '.git', 'hooks')}"))`)
  })

  it('applies no sandbox when none is available, so the caller asks', () => {
    expect(
      wrapInSandbox({ kind: 'none', available: false, detail: '' }, '/bin/sh', [], [folder], false)
    ).toBeNull()
  })
})

describe('the real sandbox', async () => {
  const status = await sandboxStatus()
  it.skipIf(!status.available)('writes in its folder only', () => {
    run(status, `echo ok > "${folder}/in.txt"; echo no > "${outside}/out.txt"`)
    expect(existsSync(path.join(folder, 'in.txt'))).toBe(true)
    expect(existsSync(path.join(outside, 'out.txt'))).toBe(false)
  })

  it.skipIf(!status.available)('never shows a never-look-in folder', () => {
    expect(run(status, `cat "${secret}/key.txt" 2>&1`)).not.toContain('private')
  })

  it.skipIf(!status.available)('cannot add a git hook', () => {
    run(status, `echo x > "${folder}/.git/hooks/pre-commit"`)
    expect(existsSync(path.join(folder, '.git', 'hooks', 'pre-commit'))).toBe(false)
  })
})
