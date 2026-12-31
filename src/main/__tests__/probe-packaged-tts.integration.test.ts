import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installOgaiEngines } from './harness/fake-ogai-engines'
import { installFakeVoiceEngines, type FakeVoiceEngine } from './harness/fake-voice-engines'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const PROBE = path.join(REPO_ROOT, 'scripts', 'probe-packaged-tts.mjs')
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml')
const tempRoots: string[] = []

/** An app with OGAI-E's engines and the first voice among its resources, where the engine is a fake one. */
function packagedApp(): { app: string; engine: FakeVoiceEngine; bin: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-packaged-tts-probe-'))
  tempRoots.push(root)
  const app = path.join(root, 'Off Grid AI Desktop.app')
  const resources = path.join(app, 'Contents', 'Resources')
  const bin = path.join(resources, 'ogai-e', 'bin')
  const { executorch: engine } = installFakeVoiceEngines(bin)
  installOgaiEngines(path.join(resources, 'ogai-e'), bin)
  fs.mkdirSync(path.join(resources, 'speech-assets'))
  fs.writeFileSync(path.join(resources, 'speech-assets', 'index.json'), '{}')
  return { app, engine, bin }
}

const probe = (app: string): { status: number | null; said: string } => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [PROBE, app], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 20_000
  })
  return { status, said: `${stdout}\n${stderr}` }
}

afterEach(() => {
  while (tempRoots.length > 0) fs.rmSync(tempRoots.pop()!, { recursive: true, force: true })
})

describe('packaged TTS release probe', () => {
  it('speaks with the engine and the voice the app carries', () => {
    const { app, engine } = packagedApp()
    const { status, said } = probe(app)
    expect(status, said).toBe(0)
    expect(engine.requests()).toMatchObject([
      {
        model: path.join(app, 'Contents', 'Resources', 'speech-assets'),
        voice: 'af_heart',
        input: 'Off Grid AI speech is ready.'
      }
    ])
  })

  it('fails when the engine cannot speak, or is not there', () => {
    const { app, engine, bin } = packagedApp()
    engine.fail('no voice today')
    expect(probe(app)).toMatchObject({
      status: 1,
      said: expect.stringContaining('no voice today')
    })
    fs.rmSync(path.join(bin, 'executorch-speech'), { recursive: true })
    expect(probe(app)).toMatchObject({
      status: 1,
      said: expect.stringContaining('missing from the installer')
    })
  })

  it('runs real synthesis after packaging and before any release upload', () => {
    const workflow = fs.readFileSync(WORKFLOW, 'utf8')
    const packageIndex = workflow.indexOf('npx electron-builder --mac')
    const probeIndex = workflow.indexOf('node scripts/probe-packaged-tts.mjs "$APP" --synthesize')
    const publishIndex = workflow.indexOf('Stage verified update assets and publish the release')
    expect(packageIndex).toBeGreaterThanOrEqual(0)
    expect(probeIndex).toBeGreaterThan(packageIndex)
    expect(publishIndex).toBeGreaterThan(probeIndex)
  })
})
