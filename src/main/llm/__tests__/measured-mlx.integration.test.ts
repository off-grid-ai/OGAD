// A Mac that measured its models before OGAI-E did keeps what it found.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { CATALOG } from '@offgrid/models'
import { installOgaiEngines } from '../../__tests__/harness/fake-ogai-engines'
import { ogai, stopOgai, takeMeasuredMlxFrom } from '../../ogai'
import { configureRuntime } from '../../runtime-env'
import { measuredMlx } from '../measured-mlx'

const model = CATALOG.find(({ kind, files }) => kind === 'vision' && files.length === 2)!
const file = model.files.find(({ role }) => role === 'primary')!.name
const mlx = 'Qwen3-1.7B-4bit'
const measured = { mlx: { turnSeconds: 1 }, llamacpp: { turnSeconds: 2 }, at: 1 }
let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-measured-mlx-'))
  const modelsDir = path.join(root, 'models')
  fs.mkdirSync(modelsDir)
  fs.writeFileSync(path.join(modelsDir, file), `GGUF${'x'.repeat(1024)}`)
  const engines = path.join(root, 'resources', 'ogai-e')
  fs.mkdirSync(path.join(root, 'bin'))
  installOgaiEngines(engines, path.join(root, 'bin'))
  // What a Mac's engine folder says about MLX.
  const pins = {
    'uv.json': { uv_macos_arm64: { url: 'https://127.0.0.1/uv', sha256: 'a'.repeat(64) } }
  }
  fs.mkdirSync(path.join(engines, 'resources'))
  for (const [name, says] of Object.entries({
    ...pins,
    'backend_versions.json': { mlx: { metal: 'mlx-lm-0.32.2' } }
  }))
    fs.writeFileSync(path.join(engines, 'resources', name), JSON.stringify(says))
  configureRuntime({
    dataDir: root,
    modelsDir,
    resourceDirs: [path.join(root, 'resources')]
  })
})

afterEach(async () => {
  await stopOgai()
  configureRuntime({ dataDir: undefined, modelsDir: undefined, resourceDirs: undefined })
  fs.rmSync(root, { recursive: true, force: true })
})

it('hands OGAI-E what this Mac measured, and leaves out a model that is gone', async () => {
  const kept = (gguf: string, use: string): Record<string, unknown> => ({
    [`${gguf}|${mlx}`]: { gguf, mlx, use, measured }
  })
  fs.writeFileSync(
    path.join(root, 'mlx-choices.json'),
    JSON.stringify({ ...kept(model.id, 'mlx'), ...kept('someone/deleted-GGUF', 'mlx') })
  )
  takeMeasuredMlxFrom(measuredMlx) // As the app does when it opens.
  await ogai()
  const now = path.join(root, 'ogai-e', 'mlx-choices.json')
  expect(JSON.parse(fs.readFileSync(now, 'utf8'))).toEqual(kept(file, 'mlx'))
})
