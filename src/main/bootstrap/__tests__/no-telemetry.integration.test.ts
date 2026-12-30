// The app's own ONNX Runtime runs a model and leaves nothing of Microsoft's behind: no device ID, no upload queue.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import '../no-telemetry'

// Test scripts set the switch as well. Only the app's own may count here.
vi.hoisted(() => delete process.env.ORT_DISABLE_TELEMETRY)

const RUN = `
  const ort = require('onnxruntime-node')
  ort.InferenceSession.create(process.argv[1]).then((model) => console.log(model.inputNames.length, 'input'))
`

it.runIf(process.platform !== 'win32')('a helper process runs a model with uploads off', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-no-telemetry-'))
  try {
    // ONNX Runtime keeps quiet by itself on a test server, so the helper must not know it is on one.
    const { CI: _ci, GITHUB_ACTIONS: _actions, XDG_CACHE_HOME: _cache, ...env } = process.env
    const said = execFileSync(
      process.execPath,
      [
        '-e',
        RUN,
        path.resolve('../ogai-e/packages/server/models/openwakeword/embedding_model.onnx')
      ],
      { env: { ...env, HOME: home }, encoding: 'utf8' }
    )
    expect(said).toContain('1 input')
    const left = fs.readdirSync(home, { recursive: true }).map(String)
    expect(left.filter((file) => /microsoft|onnxruntime/i.test(file))).toEqual([])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
