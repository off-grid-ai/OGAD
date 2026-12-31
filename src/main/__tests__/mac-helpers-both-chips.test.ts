import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'

const root = path.resolve(__dirname, '../../..')
const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

// The real compiler builds the real helpers, so this runs on a Mac.
describe.runIf(process.platform === 'darwin')('Mac helpers', () => {
  it.each([
    ['build-keychain-bootstrap.sh', 'keychain-bootstrap.node'],
    ['build-location.sh', 'location.node'],
    ['build-computer-use-capture.sh', 'computer-use-capture']
  ])('%s builds one file for Apple silicon and Intel', (script, output) => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ogad-helpers-'))
    roots.push(out)
    execFileSync('bash', [path.join(root, 'scripts', script), out], { cwd: root })
    const archs = execFileSync('lipo', ['-archs', path.join(out, output)], { encoding: 'utf8' })
    expect(archs.trim().split(/\s+/).sort()).toEqual(['arm64', 'x86_64'])
  }, 180_000)
})
