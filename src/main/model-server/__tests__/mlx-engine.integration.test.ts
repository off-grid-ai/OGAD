// "Add MLX" on a Mac. OGAI-E's own set-up runs; uv, which would download Python and mlx-lm, is a stand-in.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installOgaiEngines } from '../../__tests__/harness/fake-ogai-engines'
import { configureRuntime } from '../../runtime-env'

const said: { state: string; percent?: number }[] = []
vi.mock('electron', async (original) => ({
  ...(await original<object>()),
  BrowserWindow: {
    getAllWindows: () => [
      {
        webContents: {
          send: (_channel: string, status: (typeof said)[number]) => said.push(status)
        }
      }
    ]
  }
}))
const { addMlxEngine, mlxEngineStatus } = await import('../mlx-engine')

const real = (['platform', 'arch'] as const).map(
  (name) => [name, Object.getOwnPropertyDescriptor(process, name)!] as const
)
let root: string
let uv: string

const write = (at: string, says: string, mode = 0o644): void => {
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.writeFileSync(at, says, { mode })
}

beforeEach(() => {
  said.length = 0
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
  Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
  vi.spyOn(os, 'release').mockReturnValue('25.0.0')
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-add-mlx-'))
  const engines = path.join(root, 'resources', 'ogai-e')
  fs.mkdirSync(path.join(root, 'bin'))
  installOgaiEngines(engines, path.join(root, 'bin'))
  write(
    path.join(engines, 'resources', 'uv.json'),
    JSON.stringify({
      uv_macos_arm64: { version: '1', url: 'https://127.0.0.1/uv', sha256: 'a'.repeat(64), size: 1 }
    })
  )
  write(
    path.join(engines, 'resources', 'backend_versions.json'),
    JSON.stringify({ mlx: { metal: 'mlx-lm-0.32.2' } })
  )
  uv = path.join(root, 'ogai-e', 'lemonade', 'cache', 'bin', 'uv', '1', 'uv')
  configureRuntime({ dataDir: root, resourceDirs: [path.join(root, 'resources')] })
})

afterEach(() => {
  for (const [name, was] of real) Object.defineProperty(process, name, was)
  vi.restoreAllMocks()
  configureRuntime({ dataDir: undefined, resourceDirs: undefined })
  fs.rmSync(root, { recursive: true, force: true })
})

const UV = `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'venv') {
  fs.mkdirSync(args.at(-1) + '/bin', { recursive: true })
  fs.copyFileSync(__filename, args.at(-1) + '/bin/python')
}
`

it('says how far it is, is asked for once however often it is pressed, and is then here', async () => {
  write(uv, UV, 0o755)
  expect(await mlxEngineStatus()).toEqual({ state: 'missing' })
  const [one, two] = [addMlxEngine(), addMlxEngine()]
  expect(await one).toEqual({ state: 'installed' })
  expect(await two).toEqual({ state: 'installed' })
  await vi.waitFor(() => expect(said.at(-1)).toEqual({ state: 'installed' }))
  const steps = said.flatMap(({ percent }) => (percent === undefined ? [] : [percent]))
  expect(steps).toEqual([...steps].sort((a, b) => a - b))
  expect(steps).toEqual(expect.arrayContaining([0, 15, 90]))
  // Where the app kept it before OGAI-E, so an older version of the app still finds it.
  const store = path.join(root, 'engine', 'cache', 'bin', 'mlx', 'metal', 'active.json')
  expect(fs.existsSync(store)).toBe(true)
})

it('says why when it does not install, and can be asked again', async () => {
  write(uv, `#!${process.execPath}\nconsole.error('No space left'); process.exit(1)\n`, 0o755)
  expect(await addMlxEngine()).toMatchObject({ state: 'missing', error: expect.any(String) })
  write(uv, UV, 0o755)
  expect(await addMlxEngine()).toEqual({ state: 'installed' })
})

it('is not offered on a Mac it cannot run on', async () => {
  vi.mocked(os.release).mockReturnValue('23.6.0')
  expect(await mlxEngineStatus()).toBeUndefined()
  expect(await addMlxEngine()).toBeUndefined()
})
