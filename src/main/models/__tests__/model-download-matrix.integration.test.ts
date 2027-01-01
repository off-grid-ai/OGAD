// Release journeys #17-#19, #21, and #23 through the production desktop model manager.
// Only boundaries outside Off Grid AI are controlled: HTTP serves small deterministic
// model bytes, while tiny executable fixtures stand in for the native image, STT,
// and TTS runtimes. Download sequencing, integrity checks, filesystem promotion,
// installed/readiness decisions, activation, and runtime selection all stay real.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spokenWav } from '../../__tests__/harness/fake-whisper-engine'
import { installOgaiEngines } from '../../__tests__/harness/fake-ogai-engines'
import { requestsTo } from '../../__tests__/harness/ogai-requests'

const originalDataDir = process.env.OFFGRID_DATA_DIR
const originalBinDir = process.env.OFFGRID_BIN_DIR
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-model-download-matrix-'))
const dataDir = path.join(testRoot, 'data')
const binDir = path.join(testRoot, 'bin')
process.env.OFFGRID_DATA_DIR = dataDir
process.env.OFFGRID_BIN_DIR = binDir

vi.mock('electron', () => ({
  net: { isOnline: () => true },
  // Activating a Computer Use model tells open windows its role changed: there are none here.
  BrowserWindow: { getAllWindows: () => [] },
  app: {
    getPath: () => dataDir,
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getVersion: () => 'test'
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

const manager = await import('../../models-manager')
const { CATALOG } = await import('@offgrid/models')

type CatalogModel = (typeof CATALOG)[number]
type ModelFile = CatalogModel['files'][number]
type ModelDownloadProgress = import('../../models-manager').DownloadProgress

const byKind = (kind: CatalogModel['kind'], fileCount?: number): CatalogModel => {
  const entry = CATALOG.find(
    (candidate) =>
      candidate.kind === kind && (fileCount === undefined || candidate.files.length === fileCount)
  )
  if (!entry) throw new Error(`Model catalog needs an installable ${kind} fixture`)
  return entry
}

// The catalog no longer has a pure single-file 'text' kind — every former text
// model ships an mmproj so it's classified 'vision', and the vision model IS the
// chat model (activates into the `.text` chat slot). Single-file download
// mechanics are exercised with any single-file model (image/voice exist).
// Synthetic HTTP fixtures cannot satisfy immutable catalog checksums.
const singleFileModels = CATALOG.filter((m) => m.files.length === 1 && !m.files[0]?.sha256)
const chatModel = byKind('vision', 2)
const visionModel = byKind('vision', 2)
const holoGrounder = CATALOG.find((candidate) => candidate.id === 'mradermacher/Holo-3.1-4B-GGUF')
if (!holoGrounder) throw new Error('Model catalog needs the dual-capability Holo3.1-4B fixture')
// A multi-file image pack (diffusion model + text encoder + VAE). Its files carry checksums, which
// synthetic bytes cannot match, so the fixture serves this pack without them: this case is about the
// whole stack landing, not verification.
const imageModel = byKind('image', 3)
for (const file of imageModel.files) delete file.sha256
const speechModel = CATALOG.find(
  (candidate) => candidate.kind === 'transcription' && candidate.engine === 'parakeet'
)
if (!speechModel) throw new Error('Model catalog needs an installable Parakeet fixture')

const installedByTest = new Set<string>()

function executable(file: string, source: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, source, { mode: 0o755 })
}

function modelBytes(file: ModelFile, seed: number): Buffer {
  if (file.name.endsWith('.gguf')) {
    return Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2_044, seed)])
  }
  return Buffer.from(`off-grid-${file.name}-${seed}`)
}

interface PendingResponse {
  url: string
  resolve: (response: Response) => void
}

function controlledHttp(): PendingResponse[] {
  const pending: PendingResponse[] = []
  const real = globalThis.fetch
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request, init?: RequestInit) =>
      // The engines on this computer answer for themselves; only the internet is held back.
      String(input).startsWith('http://127.0.0.1:')
        ? real(input, init)
        : new Promise<Response>((resolve) => {
            pending.push({ url: String(input), resolve })
          })
    )
  )
  return pending
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the download boundary')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function downloadEveryRequiredFile(entry: CatalogModel): Promise<{
  progress: ModelDownloadProgress[]
  bytes: Map<string, Buffer>
}> {
  const pending = controlledHttp()
  const progress: ModelDownloadProgress[] = []
  const bytes = new Map<string, Buffer>()
  const result = manager.downloadModel(entry.id, (event) => progress.push(event))

  for (const [index, file] of entry.files.entries()) {
    await waitFor(() => pending.length === index + 1)
    expect(pending[index]!.url).toBe(file.url)

    // A model is never ready while its current or any later required file is pending.
    expect(await manager.listInstalled()).not.toContain(entry.id)
    expect((await manager.getStorageInfo()).models.map((model) => model.id)).not.toContain(entry.id)

    const body = modelBytes(file, index + 1)
    bytes.set(file.name, body)
    pending[index]!.resolve(
      new Response(new Uint8Array(body), {
        status: 200,
        headers: { 'content-length': String(body.length) }
      })
    )

    if (index < entry.files.length - 1) {
      await waitFor(() => pending.length === index + 2)
      expect(fs.readFileSync(path.join(dataDir, 'models', file.name))).toEqual(body)
      expect(await manager.listInstalled()).not.toContain(entry.id)
    }
  }

  await expect(result).resolves.toEqual({ success: true })
  installedByTest.add(entry.id)

  expect(await manager.listInstalled()).toContain(entry.id)
  expect(manager.downloadStatus(entry.id)).toMatchObject({
    modelId: entry.id,
    status: 'completed',
    percent: 100
  })
  expect(progress[0]).toMatchObject({ modelId: entry.id, status: 'downloading', percent: 0 })
  expect(progress.at(-1)).toMatchObject({ modelId: entry.id, status: 'completed', percent: 100 })
  for (const file of entry.files) {
    expect(fs.readFileSync(path.join(dataDir, 'models', file.name))).toEqual(bytes.get(file.name))
    expect(fs.existsSync(path.join(dataDir, 'models', `${file.name}.part`))).toBe(false)
  }

  return { progress, bytes }
}

function seedInstalledCatalogModel(entry: CatalogModel): void {
  for (const [index, file] of entry.files.entries()) {
    fs.writeFileSync(path.join(dataDir, 'models', file.name), modelBytes(file, index + 1))
  }
  installedByTest.add(entry.id)
}

beforeAll(() => {
  fs.mkdirSync(path.join(dataDir, 'models'), { recursive: true })

  // Native process boundaries only. OGAI-E finds this program among its engines and passes the
  // downloaded Parakeet paths to it.
  executable(
    path.join(binDir, 'sherpa-onnx', 'bin', 'sherpa-onnx-offline'),
    '#!/bin/sh\nprintf \'%s\\n\' \'{"text":"downloaded model dictation works"}\'\n'
  )
  executable(path.join(binDir, 'sd', 'sd-server'), '#!/bin/sh\nexit 0\n')
  installOgaiEngines(path.join(testRoot, 'resources', 'ogai-e'), binDir)
  process.env.OFFGRID_RESOURCE_DIR = path.join(testRoot, 'resources')
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const id of installedByTest) {
    await manager.deleteModel(id)
    await manager.clearDownload(id)
  }
  installedByTest.clear()
  fs.rmSync(path.join(dataDir, 'models', 'active-model.json'), { force: true })
  fs.rmSync(path.join(dataDir, 'models', 'active-modalities.json'), { force: true })
})

afterAll(async () => {
  await (await import('../../ogai')).stopOgai()
  delete process.env.OFFGRID_RESOURCE_DIR
  if (originalDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = originalDataDir
  if (originalBinDir === undefined) delete process.env.OFFGRID_BIN_DIR
  else process.env.OFFGRID_BIN_DIR = originalBinDir
  fs.rmSync(testRoot, { recursive: true, force: true })
})

describe('model download release matrix', () => {
  it('a downloaded chat model is made ready by OGAI-E before anyone loads it, and a picture model is not', async () => {
    const { prepareDownloadedModels } = await import('../../llm/prepare-downloaded')
    prepareDownloadedModels()
    const prepared = requestsTo('/v1/models/prepare')
    await downloadEveryRequiredFile(chatModel)
    await vi.waitFor(() => expect(prepared).toMatchObject([{ status: 202 }]), { timeout: 10_000 })
    expect((JSON.parse(prepared[0]!.body) as { context: number }).context).toBeGreaterThan(0)
    const { ogai } = await import('../../ogai')
    expect(await (await ogai()).loaded(), 'nothing is loaded for it').toEqual([])
    vi.unstubAllGlobals()
    await downloadEveryRequiredFile(imageModel)
    expect(prepared).toHaveLength(1)
  })

  it('downloads the GGUF selected in the file picker even when the repo is cataloged', async () => {
    const repoId = 'prism-ml/Ternary-Bonsai-2-27B-gguf'
    const selected = 'Ternary-Bonsai-2-27B-Q2_0.gguf'
    const projector = 'Ternary-Bonsai-2-27B-mmproj-Q8_0.gguf'
    const requested: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input)
        requested.push(url)
        if (url.includes('/api/models/')) {
          return new Response(
            JSON.stringify({
              siblings: [
                { rfilename: selected, size: 2048 },
                { rfilename: projector, size: 2048 }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (url.endsWith(selected) || url.endsWith(projector)) {
          return new Response(
            new Uint8Array(Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(2044)])),
            {
              status: 200,
              headers: { 'content-length': '2048' }
            }
          )
        }
        throw new Error(`Unexpected download: ${url}`)
      })
    )

    try {
      expect(await manager.downloadModel(repoId, undefined, selected)).toEqual({ success: true })
      expect(requested.some((url) => url.endsWith(selected))).toBe(true)
      expect(requested.some((url) => url.endsWith('Ternary-Bonsai-2-27B-PTQ1_0.gguf'))).toBe(false)
      expect(fs.existsSync(path.join(dataDir, 'models', selected))).toBe(true)
      expect(
        (await manager.getStorageInfo()).models.find((model) => model.name === 'Bonsai 2 27B')?.kind
      ).toBe('vision')
      const catalogPrimary = 'Ternary-Bonsai-2-27B-PTQ1_0.gguf'
      fs.writeFileSync(path.join(dataDir, 'models', catalogPrimary), 'GGUF')
      expect(await manager.setActiveModel(repoId)).toEqual({ success: true })
      const active = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'models', 'active-model.json'), 'utf8')
      )
      expect(active.primary).toBe(catalogPrimary)
    } finally {
      fs.rmSync(path.join(dataDir, 'models', selected), { force: true })
      fs.rmSync(path.join(dataDir, 'models', projector), { force: true })
      fs.rmSync(path.join(dataDir, 'models', 'Ternary-Bonsai-2-27B-PTQ1_0.gguf'), { force: true })
      await manager.clearDownload(repoId)
    }
  })

  it('a GGUF picked from Hugging Face fetches its published MTP head in the same download', async () => {
    const repoId = 'someone/gemma-4-E4B-it-GGUF'
    const selected = 'gemma-4-E4B-it-Q4_K_M.gguf'
    const { mtpHeadForPrimaryFile } = await import('@offgrid/models')
    const head = mtpHeadForPrimaryFile(selected)!
    const requested: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input)
        requested.push(url)
        if (url.includes('/api/models/')) {
          return new Response(JSON.stringify({ siblings: [{ rfilename: selected, size: 2048 }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }
        if (url.endsWith(selected)) {
          return new Response(
            new Uint8Array(Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(2044)])),
            { status: 200, headers: { 'content-length': '2048' } }
          )
        }
        // The head's bytes are the published file's; this fixture cannot reproduce its checksum.
        if (url === head.url) return new Response('missing', { status: 404 })
        throw new Error(`Unexpected download: ${url}`)
      })
    )

    try {
      const result = await manager.downloadModel(repoId, undefined, selected)
      expect(requested.filter((url) => url.endsWith(selected))).toHaveLength(1)
      expect(requested).toContain(head.url)
      // The head is part of the model's job: the model is not ready while its head is missing.
      expect(result.success).toBe(false)
      expect(await manager.listInstalled()).not.toContain(repoId)
    } finally {
      fs.rmSync(path.join(dataDir, 'models', selected), { force: true })
      await manager.clearDownload(repoId)
    }
  })

  it('downloads the chat (vision) model with observable progress and makes it activatable (#17)', async () => {
    const { progress } = await downloadEveryRequiredFile(chatModel)

    expect(
      progress.some((event) => event.status === 'downloading' && (event.percent ?? 0) > 0)
    ).toBe(true)
    // A chat/vision model activates into the `.text` (chat LLM) slot via setActiveModel.
    expect(await manager.activateModel(chatModel.id)).toEqual({ success: true })
    expect(manager.getActiveModalities().text).toBe(chatModel.id)
    expect(await manager.getActiveModelIds()).toContain(chatModel.id)
  })

  it('does not make a vision model ready until weights and projector complete (#18)', async () => {
    await downloadEveryRequiredFile(visionModel)

    expect(await manager.activateModel(visionModel.id)).toEqual({ success: true })
    const active = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'models', 'active-model.json'), 'utf8')
    ) as { id: string; primary: string; mmproj: string }
    expect(active).toEqual({
      id: visionModel.id,
      primary: visionModel.files.find((file) => file.role === 'primary')!.name,
      mmproj: visionModel.files.find((file) => file.role === 'mmproj')!.name
    })
  })

  it('activates Holo 4B for the product rail that the user selected', async () => {
    // The immutable catalog checksums are proven by the shared package tests.
    // This journey starts at the installed-model boundary and proves which
    // active slot receives the same dual-capability package.
    seedInstalledCatalogModel(holoGrounder)
    expect(await manager.listInstalled()).toContain(holoGrounder.id)

    expect(await manager.activateModel(holoGrounder.id, 'computer_use')).toEqual({ success: true })
    expect(manager.getActiveModalities().computer_use).toBe(holoGrounder.id)
    expect(manager.getActiveModalities().text).toBeNull()
  })

  it('makes a complete Parakeet download selectable by the real dictation service (#19)', async () => {
    const { getActiveTranscription } = await import('../../transcription/select')
    // No app database in this runner (it cannot load the native DB module — see
    // vitest.config.ts), and this journey has no language preference to honor: the reader
    // is the boundary, so it answers with the same default a fresh profile would.
    const noStoredPreferences = <T>(_key: string, fallback: T): T => fallback
    expect(getActiveTranscription(noStoredPreferences).isAvailable()).toBe(false)

    await downloadEveryRequiredFile(speechModel)
    expect(await manager.activateModel(speechModel.id)).toEqual({ success: true })
    const dictation = getActiveTranscription(noStoredPreferences)

    fs.writeFileSync(path.join(testRoot, 'synthetic.wav'), spokenWav())
    expect(dictation.isAvailable()).toBe(true)
    await expect(
      dictation.transcribe({ path: path.join(testRoot, 'synthetic.wav') }, { alreadyWav16k: true })
    ).resolves.toEqual({ text: 'downloaded model dictation works', language: 'en' })
  })

  it('keeps a multi-file image model unavailable until the whole runtime stack lands (#21)', async () => {
    const { imageGenStatus } = await import('../../imagegen')
    expect(imageGenStatus()).toMatchObject({ available: false, models: [] })

    await downloadEveryRequiredFile(imageModel)
    expect(await manager.activateModel(imageModel.id)).toEqual({ success: true })

    const status = imageGenStatus()
    expect(status.available).toBe(true)
    expect(status.models).toContain(imageModel.files.find((file) => file.role === 'primary')!.name)
    expect(status.active).toBe(imageModel.files.find((file) => file.role === 'primary')!.name)
  })

  it('keeps concurrent downloads ordered and isolated when the second completes first', async () => {
    const concurrentModels = singleFileModels.slice(0, 2)
    const [firstModel, secondModel] = concurrentModels
    if (!firstModel || !secondModel) {
      throw new Error('Model catalog needs two single-file text fixtures')
    }

    const firstFile = firstModel.files[0]!
    const secondFile = secondModel.files[0]!
    const firstBytes = modelBytes(firstFile, 31)
    const secondBytes = modelBytes(secondFile, 47)

    const pending = controlledHttp()
    const firstProgress: ModelDownloadProgress[] = []
    const secondProgress: ModelDownloadProgress[] = []

    const firstDownload = manager.downloadModel(firstModel.id, (event) => firstProgress.push(event))
    await waitFor(() => pending.length === 1)
    const secondDownload = manager.downloadModel(secondModel.id, (event) =>
      secondProgress.push(event)
    )
    await waitFor(() => pending.length === 2)

    const initialOrder = manager.listDownloads().map((download) => download.modelId)
    const firstWhileBothRun = manager.downloadStatus(firstModel.id)
    const secondWhileBothRun = manager.downloadStatus(secondModel.id)
    let secondResult: Awaited<typeof secondDownload> | undefined
    let firstResult: Awaited<typeof firstDownload> | undefined
    let installedAfterSecond: string[] = []
    let firstWhileSecondDone: ModelDownloadProgress | null = null
    try {
      pending[1]!.resolve(
        new Response(new Uint8Array(secondBytes), {
          status: 200,
          headers: { 'content-length': String(secondBytes.length) }
        })
      )
      secondResult = await secondDownload
      installedByTest.add(secondModel.id)
      installedAfterSecond = await manager.listInstalled()
      firstWhileSecondDone = manager.downloadStatus(firstModel.id)

      pending[0]!.resolve(
        new Response(new Uint8Array(firstBytes), {
          status: 200,
          headers: { 'content-length': String(firstBytes.length) }
        })
      )
      firstResult = await firstDownload
      installedByTest.add(firstModel.id)
    } finally {
      // Release both remote-boundary promises even if a future regression fails above.
      pending[0]?.resolve(
        new Response(new Uint8Array(firstBytes), {
          status: 200,
          headers: { 'content-length': String(firstBytes.length) }
        })
      )
      pending[1]?.resolve(
        new Response(new Uint8Array(secondBytes), {
          status: 200,
          headers: { 'content-length': String(secondBytes.length) }
        })
      )
      await Promise.allSettled([firstDownload, secondDownload])
    }

    expect(initialOrder).toEqual([firstModel.id, secondModel.id])
    expect(firstWhileBothRun).toMatchObject({
      modelId: firstModel.id,
      status: 'downloading',
      percent: 0
    })
    expect(secondWhileBothRun).toMatchObject({
      modelId: secondModel.id,
      status: 'downloading',
      percent: 0
    })
    expect(secondResult).toEqual({ success: true })
    expect(firstWhileSecondDone).toMatchObject({
      modelId: firstModel.id,
      status: 'downloading',
      percent: 0
    })
    expect(installedAfterSecond).toEqual([secondModel.id])
    expect(firstResult).toEqual({ success: true })

    expect(manager.listDownloads()).toEqual([
      expect.objectContaining({
        modelId: firstModel.id,
        status: 'completed',
        percent: 100
      }),
      expect.objectContaining({
        modelId: secondModel.id,
        status: 'completed',
        percent: 100
      })
    ])
    expect(firstProgress.every((event) => event.modelId === firstModel.id)).toBe(true)
    expect(secondProgress.every((event) => event.modelId === secondModel.id)).toBe(true)
    expect(firstProgress).toContainEqual(
      expect.objectContaining({ currentFile: firstFile.name, status: 'downloading' })
    )
    expect(secondProgress).toContainEqual(
      expect.objectContaining({ currentFile: secondFile.name, status: 'downloading' })
    )
    expect(firstProgress.at(-1)).toMatchObject({ status: 'completed', percent: 100 })
    expect(secondProgress.at(-1)).toMatchObject({ status: 'completed', percent: 100 })
    expect((await manager.listInstalled()).sort()).toEqual([firstModel.id, secondModel.id].sort())
    expect(fs.readFileSync(path.join(dataDir, 'models', firstFile.name))).toEqual(firstBytes)
    expect(fs.readFileSync(path.join(dataDir, 'models', secondFile.name))).toEqual(secondBytes)
    expect(fs.existsSync(path.join(dataDir, 'models', `${firstFile.name}.part`))).toBe(false)
    expect(fs.existsSync(path.join(dataDir, 'models', `${secondFile.name}.part`))).toBe(false)
  })

  it('caps three active downloads, exposes the FIFO queue, and drains every item (#22)', async () => {
    const queueModels = singleFileModels.slice(0, 4)
    if (queueModels.length < 4) {
      throw new Error('Model catalog needs four single-file fixtures')
    }

    const pending = controlledHttp()
    const progress = new Map<string, ModelDownloadProgress[]>()
    const downloads = queueModels.map((model) => {
      const events: ModelDownloadProgress[] = []
      progress.set(model.id, events)
      return manager.downloadModel(model.id, (event) => events.push(event))
    })

    await waitFor(() => pending.length === 3)
    const initial = manager
      .listDownloads()
      .filter((download) => queueModels.some((model) => model.id === download.modelId))
    expect(initial.filter((download) => download.status === 'downloading')).toHaveLength(3)
    expect(initial.filter((download) => download.status === 'queued')).toEqual([
      expect.objectContaining({ modelId: queueModels[3]!.id, percent: 0 })
    ])
    await expect(manager.downloadModel(queueModels[3]!.id)).resolves.toEqual({
      success: false,
      error: 'already downloading'
    })
    expect(pending).toHaveLength(3)

    try {
      const firstFile = queueModels[0]!.files[0]!
      const firstBytes = modelBytes(firstFile, 61)
      pending[0]!.resolve(
        new Response(new Uint8Array(firstBytes), {
          status: 200,
          headers: { 'content-length': String(firstBytes.length) }
        })
      )
      await expect(downloads[0]).resolves.toEqual({ success: true })
      installedByTest.add(queueModels[0]!.id)
      await waitFor(() => pending.length === 4)

      expect(manager.downloadStatus(queueModels[3]!.id)).toMatchObject({
        status: 'downloading',
        percent: 0
      })
      expect(progress.get(queueModels[3]!.id)).toEqual([
        expect.objectContaining({ status: 'queued' }),
        expect.objectContaining({ status: 'downloading' })
      ])

      for (let index = 1; index < queueModels.length; index++) {
        const file = queueModels[index]!.files[0]!
        const bytes = modelBytes(file, 61 + index)
        pending[index]!.resolve(
          new Response(new Uint8Array(bytes), {
            status: 200,
            headers: { 'content-length': String(bytes.length) }
          })
        )
      }
      const results = await Promise.all(downloads)
      for (const model of queueModels) installedByTest.add(model.id)

      expect(results).toEqual(queueModels.map(() => ({ success: true })))
      const terminal = manager
        .listDownloads()
        .filter((download) => queueModels.some((model) => model.id === download.modelId))
      expect(terminal).toHaveLength(4)
      expect(terminal.every((download) => download.status === 'completed')).toBe(true)
    } finally {
      for (const [index, response] of pending.entries()) {
        const file = queueModels[index]?.files[0]
        if (!file) continue
        const bytes = modelBytes(file, 80 + index)
        response.resolve(
          new Response(new Uint8Array(bytes), {
            status: 200,
            headers: { 'content-length': String(bytes.length) }
          })
        )
      }
      await Promise.allSettled(downloads)
    }
  })

  it('deletes only the selected installed model while another download continues (#23)', async () => {
    const existing = singleFileModels[0]
    const downloading = singleFileModels.find((m) => m.id !== existing?.id)
    if (!existing || !downloading) {
      throw new Error('Model catalog needs two single-file fixtures')
    }

    await downloadEveryRequiredFile(existing)

    const pending = controlledHttp()
    const inFlight = manager.downloadModel(downloading.id)
    await waitFor(() => pending.length === 1)
    expect(manager.downloadStatus(downloading.id)).toMatchObject({ status: 'downloading' })

    await expect(manager.deleteModel(existing.id)).resolves.toEqual({
      success: true,
      freedFiles: 1
    })
    installedByTest.delete(existing.id)
    expect(await manager.listInstalled()).not.toContain(existing.id)
    expect(manager.downloadStatus(downloading.id)).toMatchObject({ status: 'downloading' })

    const file = downloading.files[0]!
    const body = modelBytes(file, 9)
    pending[0]!.resolve(
      new Response(new Uint8Array(body), {
        status: 200,
        headers: { 'content-length': String(body.length) }
      })
    )

    await expect(inFlight).resolves.toEqual({ success: true })
    installedByTest.add(downloading.id)
    expect(fs.readFileSync(path.join(dataDir, 'models', file.name))).toEqual(body)
    expect(await manager.listInstalled()).toContain(downloading.id)
    expect(manager.downloadStatus(downloading.id)).toMatchObject({ status: 'completed' })
  })

  // Last: from here on, the app's own rule listens to every download in this file.
  it('uses the first chat model when it lands, and leaves every later choice alone', async () => {
    const second = CATALOG.find(
      (entry) =>
        entry.kind === 'vision' &&
        entry.id !== chatModel.id &&
        entry.files.length === 2 &&
        entry.files.every(
          (file) => !file.sha256 && !chatModel.files.some((own) => own.name === file.name)
        )
    )
    if (!second) throw new Error('Model catalog needs two chat models')
    const totalmem = vi.spyOn(os, 'totalmem').mockReturnValue(256e9)
    const { useFirstChatModelWhenItLands } = await import('../../model-activation-request')
    const remote = await import('../../vision/remote-vision-server')
    await import('../../setup')
    useFirstChatModelWhenItLands()
    const settled = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 300))

    // A person who chats through their server stays on it.
    remote.setRemoteVisionServerSettings({
      provider: 'custom',
      endpoint: 'https://server.test/v1',
      model: 'server-chat',
      serverId: 'my-server',
      name: 'My server'
    })
    expect(remote.remoteServerIdFor('text')).toBe('my-server')
    await downloadEveryRequiredFile(chatModel)
    await settled()
    expect(manager.getActiveModel()).toBeNull()
    for (const server of remote.getRemoteVisionServerSettings().servers)
      remote.removeRemoteVisionServer(server.id)
    await manager.deleteModel(chatModel.id)
    await manager.clearDownload(chatModel.id)
    vi.unstubAllGlobals()

    // One that does not run well here waits to be chosen.
    totalmem.mockReturnValue(1e9)
    await downloadEveryRequiredFile(chatModel)
    await settled()
    expect(manager.getActiveModel()).toBeNull()
    await manager.deleteModel(chatModel.id)
    await manager.clearDownload(chatModel.id)
    vi.unstubAllGlobals()
    totalmem.mockReturnValue(256e9)

    await downloadEveryRequiredFile(chatModel)
    await vi.waitFor(() => expect(manager.getActiveModel()).toBe(chatModel.id), { timeout: 10_000 })
    vi.unstubAllGlobals()
    await downloadEveryRequiredFile(second)
    await settled()
    expect(manager.getActiveModel()).toBe(chatModel.id)
  })
})
