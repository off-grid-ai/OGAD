import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const APP = path.resolve(__dirname, '../../..')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

/** What a release reads from a checkout whose pin file holds `pin`; null leaves the file out. */
function resolved(pin: string | null): { status: number | null; output: string; said: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ogad-ogai-e-commit-'))
  roots.push(root)
  fs.mkdirSync(path.join(root, 'scripts'))
  fs.mkdirSync(path.join(root, '.github'))
  const script = path.join(root, 'scripts', 'resolve-ogai-e-commit.sh')
  fs.copyFileSync(path.join(APP, 'scripts', 'resolve-ogai-e-commit.sh'), script)
  if (pin !== null) fs.writeFileSync(path.join(root, '.github', 'ogai-e-commit'), pin)
  const output = path.join(root, 'output')
  fs.writeFileSync(output, '')
  const { status, stderr } = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: output }
  })
  return { status, output: fs.readFileSync(output, 'utf8'), said: stderr }
}

describe.skipIf(process.platform === 'win32')('the OGAI-E commit a release builds', () => {
  const commit = '0123456789abcdef0123456789abcdef01234567'

  it('is the one the repository names', () => {
    expect(resolved(`${commit}\n`)).toMatchObject({ status: 0, output: `commit=${commit}\n` })
    const pinned = fs.readFileSync(path.join(APP, '.github', 'ogai-e-commit'), 'utf8')
    expect(resolved(pinned).status).toBe(0)
  })

  it.each([
    ['no file', null],
    ['an empty file', ''],
    ['a branch', 'main\n'],
    ['a short commit', '0123456\n'],
    ['two commits', `${commit}\n${commit}\n`]
  ])('stops the release for %s', (_what, pin) => {
    const { status, output, said } = resolved(pin)
    expect(status).toBe(1)
    expect(output).toBe('')
    expect(said).toContain('.github/ogai-e-commit')
  })
})
