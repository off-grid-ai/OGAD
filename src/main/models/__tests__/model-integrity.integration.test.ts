// Exercises the real model-manager ingress paths against a temporary models
// directory. Network delivery is the only boundary fake; validation, streaming,
// filesystem promotion, registry state, and installed-model discovery stay real.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Writable } from 'stream'
import { STORAGE_FULL_MESSAGE } from '../download-error'

const originalDataDir = process.env.OFFGRID_DATA_DIR
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-model-integrity-'))
process.env.OFFGRID_DATA_DIR = dataDir

const manager = await import('../../models-manager')
const { CATALOG } = await import('@offgrid/models')

const unavailableSource = CATALOG.find((entry) => entry.kind === 'computer_use')
if (!unavailableSource) throw new Error('Model catalog needs a Computer Use fixture')
const unavailableModel = {
  ...unavailableSource,
  id: 'offgrid-test/unavailable-computer-use',
  name: 'Unavailable Computer Use fixture',
  availability: 'coming_soon' as const,
  availabilityNote: 'This Computer Use model has no runtime adapter.'
}

// Single-file GGUF models — download-mechanics fixtures (disk-full / interrupted /
// offline). Kind-agnostic: the catalog no longer has a pure 'text' kind (every
// former text model ships an mmproj → derived 'vision'), and these scenarios test
// the download loop, not the model's modality. Single-file GGUFs exist as image /
// voice / transcription entries.
const fixtures = CATALOG.flatMap((entry) => {
  const file = entry.files.at(0)
  // These scenarios deliver stand-in bytes, so a file pinned to a SHA-256 cannot be one of them
  // (the Muse test checks the pin on its own).
  if (entry.files.length !== 1 || !file?.name.endsWith('.gguf') || file.sha256) return []
  return [{ entry, fileName: file.name, filePath: path.join(dataDir, 'models', file.name) }]
})

// 'text' dropped: the chat model is a vision model now (mmproj), so there's no
// standalone text kind to select.
const activeSelectionFixtures = ['vision', 'image', 'computer_use', 'voice', 'transcription'].map(
  (kind) => {
    const entry = CATALOG.find(
      (candidate) =>
        candidate.kind === kind &&
        candidate.files.length > 0 &&
        candidate.availability !== 'coming_soon'
    )
    if (!entry) throw new Error(`Model catalog needs an installable ${kind} fixture`)
    return { kind, entry }
  }
)

const [primary, diskFailure, interrupted, offline] = fixtures
if (!primary || !diskFailure || !interrupted || !offline) {
  throw new Error('Model catalog needs four single-file GGUF fixtures')
}

interface CapacityProbe {
  acceptedBytes: number
  partialExistedAtFailure: boolean
}

function capacityLimitedFileStream(
  filePath: string,
  capacity: number,
  probe: CapacityProbe
): fs.WriteStream {
  let remaining = capacity
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const accepted = chunk.subarray(0, remaining)
      if (accepted.length > 0) fs.appendFileSync(filePath, accepted)
      probe.acceptedBytes += accepted.length
      remaining -= accepted.length
      if (accepted.length === chunk.length) {
        callback()
        return
      }
      probe.partialExistedAtFailure = fs.statSync(filePath).size === probe.acceptedBytes
      callback(
        Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
      )
    }
  }) as unknown as fs.WriteStream
}

beforeAll(() => {
  CATALOG.push(unavailableModel)
  fs.mkdirSync(path.dirname(primary.filePath), { recursive: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const fixture of fixtures) {
    fs.rmSync(fixture.filePath, { force: true })
    fs.rmSync(`${fixture.filePath}.part`, { force: true })
  }
  for (const { entry } of activeSelectionFixtures) {
    for (const file of entry.files) {
      fs.rmSync(path.join(dataDir, 'models', file.name), { force: true })
    }
  }
  fs.rmSync(path.join(dataDir, 'models', 'active-model.json'), { force: true })
  fs.rmSync(path.join(dataDir, 'models', 'active-modalities.json'), { force: true })
})

afterAll(() => {
  const fixtureIndex = CATALOG.findIndex((entry) => entry.id === unavailableModel.id)
  if (fixtureIndex >= 0) CATALOG.splice(fixtureIndex, 1)
  if (originalDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = originalDataDir
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe('model-manager GGUF integrity', () => {
  it('refuses an unavailable Computer Use model before any network or disk work', async () => {
    const fetchBoundary = vi.fn()
    vi.stubGlobal('fetch', fetchBoundary)
    const modelsDir = path.join(dataDir, 'models')
    const filesBefore = fs.readdirSync(modelsDir).sort()

    const result = await manager.downloadModel(unavailableModel.id)

    expect(result).toEqual({ success: false, error: unavailableModel.availabilityNote })
    expect(fetchBoundary).not.toHaveBeenCalled()
    expect(fs.readdirSync(modelsDir).sort()).toEqual(filesBefore)
    expect(await manager.listInstalled()).not.toContain(unavailableModel.id)
    await expect(manager.loadComputerUseModel(unavailableModel.id)).resolves.toEqual({
      success: false,
      error: unavailableModel.availabilityNote
    })
  })

  it('rejects a truncated GGUF download before promotion or installation', async () => {
    const truncated = Buffer.from('GGUF', 'ascii')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Promise.resolve(
          new Response(truncated, {
            status: 200,
            headers: { 'content-length': String(truncated.length) }
          })
        )
      )
    )

    const result = await manager.downloadModel(primary.entry.id)

    expect(result).toEqual({
      success: false,
      error: `${primary.fileName}: downloaded file is not a valid GGUF (corrupt or truncated)`
    })
    expect(fs.existsSync(primary.filePath)).toBe(false)
    expect(await manager.listInstalled()).not.toContain(primary.entry.id)
    expect(manager.downloadStatus(primary.entry.id)).toMatchObject({
      modelId: primary.entry.id,
      status: 'failed',
      error: result.error
    })
  })

  it('rejects same-shape Muse bytes when their SHA-256 does not match the shared catalog', async () => {
    const muse = CATALOG.find((entry) => entry.id === 'unsloth/Muse-Glimmer-30B-GGUF')
    if (!muse) throw new Error('Shared model catalog must include Muse Glimmer')
    const wrongBytes = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2_000, 17)])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Promise.resolve(
          new Response(wrongBytes, {
            status: 200,
            headers: { 'content-length': String(wrongBytes.length) }
          })
        )
      )
    )

    const result = await manager.downloadModel(muse.id)

    expect(result).toEqual({
      success: false,
      error: expect.stringMatching(/checksum mismatch/i)
    })
    for (const file of muse.files) {
      expect(fs.existsSync(path.join(dataDir, 'models', file.name))).toBe(false)
      expect(fs.existsSync(path.join(dataDir, 'models', `${file.name}.part`))).toBe(false)
    }
    expect(await manager.listInstalled()).not.toContain(muse.id)
  })

  it('rejects a truncated local GGUF before copying or registration', async () => {
    const source = path.join(dataDir, 'truncated.gguf')
    fs.writeFileSync(source, Buffer.from('GGUF', 'ascii'))

    const result = await manager.importLocalModel(source)

    expect(result).toEqual({
      success: false,
      error: 'File is not a valid GGUF model (corrupt or wrong format)'
    })
    expect(fs.existsSync(path.join(dataDir, 'models', 'truncated.gguf'))).toBe(false)
    expect(manager.getLocalModels()).toEqual([])
  })

  it('contains and reports a disk-full write failure without disturbing installed state', async () => {
    const installedBytes = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2_000, 3)])
    fs.writeFileSync(primary.filePath, installedBytes)
    expect(await manager.listInstalled()).toContain(primary.entry.id)

    const body = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2_000)])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { 'content-length': String(body.length) }
          })
        )
      )
    )

    const createWriteStream = fs.createWriteStream.bind(fs)
    const capacityProbe: CapacityProbe = { acceptedBytes: 0, partialExistedAtFailure: false }
    vi.spyOn(fs, 'createWriteStream').mockImplementation((target, options) => {
      if (target === `${diskFailure.filePath}.part`) {
        return capacityLimitedFileStream(String(target), 512, capacityProbe)
      }
      return createWriteStream(target, options)
    })

    const result = await manager.downloadModel(diskFailure.entry.id)

    expect(result).toEqual({
      success: false,
      error: STORAGE_FULL_MESSAGE
    })
    expect(fs.existsSync(diskFailure.filePath)).toBe(false)
    expect(fs.existsSync(`${diskFailure.filePath}.part`)).toBe(false)
    expect(capacityProbe).toEqual({ acceptedBytes: 512, partialExistedAtFailure: true })
    expect(fs.readFileSync(primary.filePath)).toEqual(installedBytes)
    expect(await manager.listInstalled()).toContain(primary.entry.id)
    expect(await manager.listInstalled()).not.toContain(diskFailure.entry.id)
    expect(manager.downloadStatus(diskFailure.entry.id)).toMatchObject({
      modelId: diskFailure.entry.id,
      status: 'failed',
      error: result.error
    })
  })

  it('restores an interrupted download after restart and resumes it without corruption', async () => {
    const complete = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2_000, 7)])
    const splitAt = 700
    const prefix = complete.subarray(0, splitAt)
    const suffix = complete.subarray(splitAt)
    let delivery = 0
    let retryRange: string | undefined

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init?: RequestInit) => {
        delivery++
        if (delivery === 1) {
          let pull = 0
          const interruptedBody = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pull++ === 0) {
                controller.enqueue(prefix)
                return
              }
              controller.error(new Error('network connection interrupted'))
            }
          })
          return new Response(interruptedBody, {
            status: 200,
            headers: { 'content-length': String(complete.length) }
          })
        }

        retryRange = new Headers(init?.headers).get('range') ?? undefined
        return new Response(suffix, {
          status: 206,
          headers: { 'content-length': String(suffix.length) }
        })
      })
    )

    const firstAttempt = await manager.downloadModel(interrupted.entry.id)

    expect(firstAttempt).toEqual({ success: false, error: 'network connection interrupted' })
    expect(fs.readFileSync(`${interrupted.filePath}.part`)).toEqual(prefix)
    expect(fs.existsSync(interrupted.filePath)).toBe(false)

    vi.resetModules()
    const restartedManager = await import('../../models-manager')
    expect(restartedManager.listDownloads()).toContainEqual(
      expect.objectContaining({
        modelId: interrupted.entry.id,
        status: 'failed',
        error: 'network connection interrupted'
      })
    )

    const retry = await restartedManager.retryDownload(interrupted.entry.id)

    expect(retry).toEqual({ success: true })
    expect(retryRange).toBe(`bytes=${prefix.length}-`)
    expect(fs.readFileSync(interrupted.filePath)).toEqual(complete)
    expect(fs.existsSync(`${interrupted.filePath}.part`)).toBe(false)
    expect(await restartedManager.listInstalled()).toContain(interrupted.entry.id)

    vi.resetModules()
    const finalRestart = await import('../../models-manager')
    expect(finalRestart.listDownloads().map((download) => download.modelId)).not.toContain(
      interrupted.entry.id
    )
  })

  it('says that a download cut off by a quit carries on, until it does', async () => {
    const complete = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2_000, 5)])
    let quitting = true
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init?: RequestInit) => {
        if (!quitting) {
          const from = Number(new Headers(init?.headers).get('range')?.match(/\d+/)?.[0] ?? 0)
          return new Response(complete.subarray(from), {
            status: from ? 206 : 200,
            headers: { 'content-length': String(complete.length - from) }
          })
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(complete.subarray(0, 1_200))
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
          }
        })
        return new Response(body, { headers: { 'content-length': String(complete.length) } })
      })
    )
    vi.resetModules()
    const first = await import('../../models-manager')
    const id = interrupted.entry.id
    const row = (from: typeof first): unknown => from.listDownloads().find((d) => d.modelId === id)
    const running = first.downloadModel(id)
    await vi.waitFor(() => expect(fs.existsSync(`${interrupted.filePath}.part`)).toBe(true))
    await first.shutdownModelDownloads()
    await running

    quitting = false
    vi.resetModules()
    const cancelled = await import('../../models-manager')
    expect(row(cancelled)).toMatchObject({ status: 'failed', carriesOn: true })
    cancelled.cancelDownload(id)
    expect(row(cancelled)).not.toMatchObject({ carriesOn: true })

    vi.resetModules()
    const next = await import('../../models-manager')
    expect(next.resumeInterruptedDownloads()).toContain(id)
    expect(row(next)).toMatchObject({ carriesOn: true })
    await vi.waitFor(() => expect(row(next)).toMatchObject({ status: 'completed' }))
    expect(row(next)).not.toMatchObject({ carriesOn: true })
    expect(fs.readFileSync(interrupted.filePath)).toEqual(complete)
  })

  it('waits out a dropped network and finishes the download once it returns', async () => {
    const validGguf = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2_000, 9)])
    fs.writeFileSync(primary.filePath, validGguf)
    expect(await manager.listInstalled()).toContain(primary.entry.id)

    const offlineCause = Object.assign(new Error('getaddrinfo ENOTFOUND huggingface.co'), {
      code: 'ENOTFOUND'
    })
    const offlineError = Object.assign(new TypeError('fetch failed'), { cause: offlineCause })
    vi.doMock('electron', () => ({ net: { isOnline: () => false } }))
    let attempts = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (attempts++ === 0) throw offlineError
        return new Response(validGguf, {
          status: 200,
          headers: { 'content-length': String(validGguf.length) }
        })
      })
    )

    const reports: { status?: string; waiting?: string }[] = []
    const download = manager.downloadModel(offline.entry.id, (p) => reports.push(p))
    // While the network is down the download holds its place instead of failing, and says why.
    await vi.waitFor(() =>
      expect(manager.downloadStatus(offline.entry.id)).toMatchObject({
        status: 'downloading',
        waiting: 'Waiting for the internet. It carries on by itself.'
      })
    )

    expect(await download).toEqual({ success: true })
    vi.doUnmock('electron')
    // The words go as soon as the download moves again.
    expect(reports.at(-1)).toMatchObject({ status: 'completed' })
    expect(reports.at(-1)?.waiting).toBeUndefined()
    expect(attempts).toBe(2)
    expect(fs.readFileSync(offline.filePath)).toEqual(validGguf)
    expect(fs.existsSync(`${offline.filePath}.part`)).toBe(false)
    expect(await manager.listInstalled()).toEqual(
      expect.arrayContaining([primary.entry.id, offline.entry.id])
    )
  }, 15_000)
})

describe('active model deletion', () => {
  it.each(activeSelectionFixtures)(
    'clears the persisted $kind selection when its installed model is deleted',
    async ({ entry }) => {
      for (const file of entry.files) {
        fs.writeFileSync(path.join(dataDir, 'models', file.name), Buffer.alloc(2_048, 1))
      }
      expect(await manager.listInstalled()).toContain(entry.id)

      expect(await manager.activateModel(entry.id)).toEqual({ success: true })
      expect(await manager.getActiveModelIds()).toContain(entry.id)

      const deletion = await manager.deleteModel(entry.id)

      expect(deletion).toEqual({ success: true, freedFiles: entry.files.length })
      expect(await manager.getActiveModelIds()).not.toContain(entry.id)
      expect(manager.getActiveModalities()).toEqual({
        text: null,
        computer_use: null,
        image: null,
        video: null,
        speech: null,
        transcription: null
      })
      for (const file of entry.files) {
        expect(fs.existsSync(path.join(dataDir, 'models', file.name))).toBe(false)
      }

      vi.resetModules()
      const restartedManager = await import('../../models-manager')
      expect(restartedManager.getActiveModalities()).toEqual({
        text: null,
        computer_use: null,
        image: null,
        video: null,
        speech: null,
        transcription: null
      })
      expect(await restartedManager.getActiveModelIds()).not.toContain(entry.id)
    }
  )
})

describe('active model persistence', () => {
  it('keeps the selected chat (vision) model active after a module-style relaunch', async () => {
    // The chat model is a vision model now (no standalone text kind).
    const text = activeSelectionFixtures.find(({ kind }) => kind === 'vision')
    if (!text) throw new Error('Model catalog needs an installable vision fixture')

    for (const file of text.entry.files) {
      fs.writeFileSync(path.join(dataDir, 'models', file.name), Buffer.alloc(2_048, 1))
    }

    expect(await manager.activateModel(text.entry.id)).toEqual({ success: true })
    expect(manager.getActiveModalities().text).toBe(text.entry.id)
    expect(await manager.getActiveModelIds()).toContain(text.entry.id)

    vi.resetModules()
    const restartedManager = await import('../../models-manager')

    expect(restartedManager.getActiveModalities().text).toBe(text.entry.id)
    expect(await restartedManager.getActiveModelIds()).toContain(text.entry.id)
  })

  it('keeps every selected modal model active after a module-style relaunch', async () => {
    const modalModels = activeSelectionFixtures.filter(({ kind }) =>
      ['computer_use', 'image', 'voice', 'transcription'].includes(kind)
    )
    if (modalModels.length !== 4) {
      throw new Error(
        'Model catalog needs installable computer use, image, voice, and transcription fixtures'
      )
    }

    for (const { entry } of modalModels) {
      for (const file of entry.files) {
        fs.writeFileSync(path.join(dataDir, 'models', file.name), Buffer.alloc(2_048, 1))
      }
      expect(await manager.activateModel(entry.id)).toEqual({ success: true })
    }

    const selectedIds = modalModels.map(({ entry }) => entry.id)
    expect(await manager.getActiveModelIds()).toEqual(expect.arrayContaining(selectedIds))
    const activeBeforeRestart = manager.getActiveModalities()
    expect(activeBeforeRestart).toMatchObject({
      computer_use: expect.any(String),
      image: expect.any(String),
      speech: expect.any(String),
      transcription: expect.any(String)
    })

    vi.resetModules()
    const restartedManager = await import('../../models-manager')

    expect(await restartedManager.getActiveModelIds()).toEqual(expect.arrayContaining(selectedIds))
    expect(restartedManager.getActiveModalities()).toEqual(activeBeforeRestart)
  })

  it('never makes a model active while some of its files are still missing', async () => {
    // A FLUX download that died after its main file ran nothing: the image engine needs every file.
    const pack = CATALOG.find((entry) => entry.kind === 'image' && entry.files.length > 1)
    if (!pack) throw new Error('Model catalog needs a multi-file image model')
    const [first, ...rest] = pack.files
    const at = (name: string): string => path.join(dataDir, 'models', name)
    fs.writeFileSync(at(first!.name), Buffer.alloc(2_048, 1))
    try {
      const partial = await manager.activateModel(pack.id)
      expect(partial.success).toBe(false)
      expect(partial.error).toContain(`incomplete: 1 of ${pack.files.length} files`)
      expect(manager.getActiveModalities().image).toBeNull()
      expect(await manager.getActiveModelIds()).not.toContain(pack.id)

      for (const file of rest) fs.writeFileSync(at(file.name), Buffer.alloc(2_048, 1))
      expect(await manager.activateModel(pack.id)).toEqual({ success: true })
      expect(await manager.getActiveModelIds()).toContain(pack.id)
    } finally {
      for (const file of pack.files) fs.rmSync(at(file.name), { force: true })
    }
  })

  it('makes a pulled model active when it is the first of its kind, and only then', async () => {
    // The API said "download one, then send this again": the pull alone has to make that work.
    const packs = CATALOG.filter(
      (entry) => entry.kind === 'image' && entry.availability !== 'coming_soon'
    ).slice(0, 2)
    const [first, second] = packs
    if (!first || !second) throw new Error('Model catalog needs two installable image models')
    const at = (name: string): string => path.join(dataDir, 'models', name)
    const { activateIfFirstOfItsKind } = await import('../../model-activation-request')
    try {
      for (const file of first.files) fs.writeFileSync(at(file.name), Buffer.alloc(2_048, 1))
      await activateIfFirstOfItsKind(first.id)
      expect(await manager.getActiveModelIds()).toContain(first.id)

      for (const file of second.files) fs.writeFileSync(at(file.name), Buffer.alloc(2_048, 1))
      await activateIfFirstOfItsKind(second.id)
      const active = await manager.getActiveModelIds()
      expect(active).toContain(first.id)
      expect(active).not.toContain(second.id)
    } finally {
      for (const file of [...first.files, ...second.files])
        fs.rmSync(at(file.name), { force: true })
    }
  })

  it('shows a Computer Use model active only in the role Tasks gives it', async () => {
    // Review finding: the Models screens marked an old pick active while Tasks ran another model.
    const fixture = activeSelectionFixtures.find(({ kind }) => kind === 'computer_use')
    if (!fixture) throw new Error('Model catalog needs an installable computer use fixture')
    const { entry } = fixture
    for (const file of entry.files) {
      fs.writeFileSync(path.join(dataDir, 'models', file.name), Buffer.alloc(2_048, 1))
    }
    const { getComputerUseSettings, setComputerUseSettings } =
      await import('../../computer-use-settings')

    // Activating it on the Models screen makes it the grounding specialist Tasks uses.
    expect(await manager.activateModel(entry.id)).toEqual({ success: true })
    expect(getComputerUseSettings().groundingModelId).toBe(entry.id)
    expect(await manager.getActiveModelIds()).toContain(entry.id)

    // Tasks picks another grounding specialist: this one is no longer active anywhere.
    setComputerUseSettings({
      ...getComputerUseSettings(),
      groundingModelId: 'remote-vision:router:bytedance%2Fui-tars-7b'
    })
    const active = await manager.getActiveModelIds()
    expect(active).not.toContain(entry.id)
    expect(active).toContain('remote-vision:router:bytedance%2Fui-tars-7b')
  })
})
