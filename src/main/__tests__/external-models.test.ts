import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { discoverExternalModels, externalModels, onExternalModelsChanged } from '../external-models'
import { CATALOG } from '@offgrid/models'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function gguf(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(1024)]))
}

describe('external model discovery', () => {
  it('finds added folders without listing draft weights as chat models', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-'))
    roots.push(home)
    const folder = path.join(home, 'added')
    gguf(path.join(folder, 'chat.gguf'))
    gguf(path.join(folder, 'mtp-chat-Q8_0.gguf'))
    gguf(path.join(folder, 'chat-dflash.gguf'))
    const models = discoverExternalModels(home, path.join(home, 'missing'), undefined, [folder])
    expect(models.map((item) => item.name)).toEqual(['Chat'])
    expect(fs.readdirSync(folder)).toHaveLength(3)
  })

  it('does not offer Decider weights or files in hidden folders as chat models', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-'))
    roots.push(home)
    const storage = path.join(home, 'models')
    gguf(path.join(storage, 'decision-eval', 'decider-2b-v10-q8_0.gguf'))
    gguf(path.join(storage, 'decision-eval', 'decider-0.8b-q8_0.gguf'))
    gguf(path.join(storage, '.offgrid-model-transfers', 'abc', 'SmolVLM-256M-Instruct-f16.gguf'))
    gguf(path.join(storage, 'chats', 'chat.gguf'))
    const models = discoverExternalModels(home, path.join(home, 'missing'), storage)
    expect(models.map((item) => item.name)).toEqual(['Chat'])
  })

  it('finds LM Studio GGUF files in place and skips projectors', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-'))
    roots.push(home)
    const folder = path.join(home, '.lmstudio', 'models', 'publisher', 'model')
    gguf(path.join(folder, 'model.gguf'))
    gguf(path.join(folder, 'mmproj-model.gguf'))
    const models = discoverExternalModels(home, path.join(home, 'missing'))
    expect(models).toMatchObject([{ name: 'Model', source: 'LM Studio', kind: 'vision' }])
    expect(models[0]?.primary).toBe(fs.realpathSync(path.join(folder, 'model.gguf')))
    expect(models[0]?.mmproj).toBe(fs.realpathSync(path.join(folder, 'mmproj-model.gguf')))
  })

  it('names a known model file by its catalog name, never its file name', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-'))
    roots.push(home)
    const known = CATALOG.find(
      (entry) =>
        entry.kind === 'text' &&
        entry.files.length === 1 &&
        entry.files[0]!.name.toLowerCase().endsWith('.gguf')
    )!
    const folder = path.join(home, '.lmstudio', 'models', 'publisher', 'known')
    gguf(path.join(folder, known.files[0]!.name))
    const models = discoverExternalModels(home, path.join(home, 'missing'))
    expect(models.map((item) => item.name)).toEqual([known.name])
  })

  it('does not attach one projector to several weights in the same folder', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-'))
    roots.push(home)
    const folder = path.join(home, '.lmstudio', 'models', 'publisher', 'model')
    gguf(path.join(folder, 'first.gguf'))
    gguf(path.join(folder, 'second.gguf'))
    gguf(path.join(folder, 'mmproj.gguf'))
    const models = discoverExternalModels(home, path.join(home, 'missing'))
    expect(models).toHaveLength(2)
    expect(models.every((item) => item.kind === 'text' && !item.mmproj)).toBe(true)
  })

  it('resolves Ollama manifest model layers to GGUF blobs', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-'))
    roots.push(home)
    const root = path.join(home, 'ollama-models')
    const digest = 'a'.repeat(64)
    const blob = path.join(root, 'blobs', `sha256-${digest}`)
    gguf(blob)
    const projectorDigest = 'b'.repeat(64)
    const projector = path.join(root, 'blobs', `sha256-${projectorDigest}`)
    gguf(projector)
    const manifest = path.join(
      root,
      'manifests',
      'registry.ollama.ai',
      'library',
      'example',
      'latest'
    )
    fs.mkdirSync(path.dirname(manifest), { recursive: true })
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        layers: [
          { mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${digest}` },
          {
            mediaType: 'application/vnd.ollama.image.projector',
            digest: `sha256:${projectorDigest}`
          }
        ]
      })
    )
    expect(discoverExternalModels(home, root)).toMatchObject([
      {
        name: 'Example',
        source: 'Ollama',
        primary: fs.realpathSync(blob),
        mmproj: fs.realpathSync(projector),
        kind: 'vision'
      }
    ])
  })

  it('finds nested GGUF files in a selected storage folder without treating root files as external', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-'))
    roots.push(home)
    const selected = path.join(home, 'chosen')
    gguf(path.join(selected, 'managed.gguf'))
    gguf(path.join(selected, 'publisher', 'model.gguf'))
    const models = discoverExternalModels(home, path.join(home, 'missing'), selected)
    expect(models).toMatchObject([{ name: 'Model', source: 'Selected folder' }])
  })

  it('does not offer image or incomplete vision packages as chat models', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-'))
    roots.push(home)
    const folder = path.join(home, '.lmstudio', 'models', 'publisher', 'model')
    const image = CATALOG.find(
      (entry) => entry.kind === 'image' && entry.files.some((part) => part.name.endsWith('.gguf'))
    )
    const vision = CATALOG.find(
      (entry) => entry.kind === 'vision' && entry.files.some((part) => part.role === 'mmproj')
    )
    if (!image || !vision) throw new Error('Catalog needs image and vision packages')
    const imageWeight = image.files.find((part) => part.name.endsWith('.gguf'))!
    const visionWeight = vision.files.find(
      (part) => part.role === 'primary' && part.name.endsWith('.gguf')
    )!
    gguf(path.join(folder, path.basename(imageWeight.name)))
    gguf(path.join(folder, path.basename(visionWeight.name)))
    expect(discoverExternalModels(home, path.join(home, 'missing'))).toEqual([])
  })
})

describe('models other folders hold, between searches', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('answers at once from the last search, then tells the app about a model added since', async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'og-external-')))
    roots.push(home)
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('OLLAMA_MODELS', path.join(home, 'no-ollama'))
    vi.useFakeTimers({ toFake: ['Date'] })
    const storage = path.join(home, 'storage')
    const added = path.join(home, 'added')
    gguf(path.join(added, 'a', 'first.gguf'))
    const names = (): string[] => externalModels(storage, [added]).map((item) => item.name)
    expect(names()).toEqual(['First'])

    gguf(path.join(added, 'b', 'second.gguf'))
    expect(names()).toEqual(['First'])

    const changed = new Promise<void>((resolve) => {
      const stop = onExternalModelsChanged(() => {
        stop()
        resolve()
      })
    })
    vi.setSystemTime(Date.now() + 31_000)
    expect(names()).toEqual(['First'])
    await changed
    expect(names()).toEqual(['First', 'Second'])

    // A model removed outside the app is gone from the very next list.
    fs.rmSync(path.join(added, 'a'), { recursive: true })
    expect(names()).toEqual(['Second'])
    // A folder added or removed in Settings is read straight away.
    expect(externalModels(storage, [])).toEqual([])
  })
})
