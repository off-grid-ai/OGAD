import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mlxReady, mlxStore } from 'ogai-e'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { shareMlx } from '../share-mlx'

let dir: string
const app = (): string => path.join(dir, 'engine', 'cache')
const ogai = (): string => path.join(dir, 'ogai-e', 'lemonade', 'cache')

/** The records an MLX install leaves. */
function install(cache: string, env = 'mlx-lm-0.32.2-3797f8'): void {
  const at = path.join(mlxStore(cache), 'envs', env)
  fs.mkdirSync(path.join(at, 'venv', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(at, 'venv', 'bin', 'python'), '')
  fs.writeFileSync(path.join(at, 'lemonade-ready.json'), '{"id":"mlx-lm-0.32.2"}')
  fs.writeFileSync(
    path.join(mlxStore(cache), 'active.json'),
    JSON.stringify({ id: 'mlx-lm-0.32.2', env })
  )
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-mlx-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe.skipIf(process.platform === 'win32')('one MLX for the app and OGAI-E', () => {
  it('has the MLX that was added before', () => {
    install(app())
    shareMlx(app(), ogai())
    expect(mlxReady(ogai(), 'mlx-lm-0.32.2')).toBe(true)
  })

  it('has the MLX that is added later, from either side, and starts again without trouble', () => {
    shareMlx(app(), ogai())
    expect(mlxReady(ogai(), 'mlx-lm-0.32.2')).toBe(false)
    install(ogai())
    shareMlx(app(), ogai())
    expect(mlxReady(app(), 'mlx-lm-0.32.2')).toBe(true)
  })

  it('leaves an MLX that OGAI-E already has alone', () => {
    install(ogai())
    shareMlx(app(), ogai())
    expect(fs.lstatSync(mlxStore(ogai())).isSymbolicLink()).toBe(false)
    expect(mlxReady(ogai(), 'mlx-lm-0.32.2')).toBe(true)
  })
})
