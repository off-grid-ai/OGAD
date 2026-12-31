import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import type * as FsModule from 'node:fs'
import {
  startFakeDownloadHost,
  type FakeDownloadHost,
  type HostedFile
} from './harness/fake-download-host'

// The GPU driver boundary: the kernel's /dev/nvidiaN nodes and /proc/driver/nvidia/version, read
// through the real nvidia-driver module. Every other path is the real disk.
const fixture = vi.hoisted(() => ({ root: '', driver: true, driverVersion: null as string | null }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  const readdirSync = ((dir: FsModule.PathLike, ...rest: unknown[]) =>
    String(dir) === '/dev'
      ? fixture.driver
        ? ['null', 'nvidia0', 'nvidiactl']
        : ['null']
      : (actual.readdirSync as (...args: unknown[]) => unknown)(
          dir,
          ...rest
        )) as typeof actual.readdirSync
  const readFileSync = ((file: FsModule.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file) !== '/proc/driver/nvidia/version')
      return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest)
    if (!fixture.driverVersion) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return `NVRM version: NVIDIA UNIX x86_64 Kernel Module  ${fixture.driverVersion}  Release Build\n`
  }) as typeof actual.readFileSync
  const fs = { ...actual, readdirSync, readFileSync }
  return { ...fs, default: fs }
})

// The computer's own idea of whether it is online.
vi.mock('electron', () => ({ net: { isOnline: () => true } }))

const version = 'test-v1'
const PACK_ORIGIN = 'https://runtime.getoffgridai.co'
const packPath = `/desktop/cuda/linux/${version}.tar.gz`
const url = `${PACK_ORIGIN}${packPath}`
let host: FakeDownloadHost | undefined

/** Serve the pack from a local host that answers Range requests as `range` says. */
async function serve(
  bytes: Buffer,
  range: 'honest' | 'refuse-416' | 'wrong-range' = 'honest',
  behaviour: Pick<HostedFile, 'wholeFileAnswers' | 'dropAfter'> = {}
): Promise<FakeDownloadHost> {
  host = await startFakeDownloadHost({ [packPath]: { bytes, range, ...behaviour } })
  vi.stubGlobal('fetch', host.fetchFor(PACK_ORIGIN))
  return host
}
let originalPlatform: PropertyDescriptor | undefined
let originalArch: PropertyDescriptor | undefined
const originalLibraryPath = process.env.LD_LIBRARY_PATH

/** The pack's chat engine, as a script: `--list-devices` reports a CUDA GPU unless told not to. */
function archive(withSpeechLibraries = true, withGpu = true): Buffer {
  const source = path.join(fixture.root, 'source', 'bin', 'llama-cuda')
  fs.mkdirSync(source, { recursive: true })
  const devices = withGpu ? '  CUDA0: Test GPU (8192 MiB, 8000 MiB free)\\n' : ''
  fs.writeFileSync(
    path.join(source, 'llama-server'),
    `#!/bin/sh\nprintf 'Available devices:\\n${devices}'\nexit 0\n`,
    { mode: 0o755 }
  )
  if (withSpeechLibraries) {
    const onnx = path.join(fixture.root, 'source', 'bin', 'onnx-cuda')
    fs.mkdirSync(onnx, { recursive: true })
    fs.writeFileSync(path.join(onnx, 'libcublasLt.so.13'), 'test')
    fs.writeFileSync(path.join(onnx, 'libcudnn.so.9'), 'test')
  }
  const output = path.join(fixture.root, 'source.tar.gz')
  const result = spawnSync('tar', ['-czf', output, '-C', path.join(fixture.root, 'source'), 'bin'])
  expect(result.status).toBe(0)
  return fs.readFileSync(output)
}

function manifest(bytes: Buffer, digest = createHash('sha256').update(bytes).digest('hex')): void {
  fs.writeFileSync(
    path.join(fixture.root, 'performance-packs.json'),
    JSON.stringify({
      schemaVersion: 1,
      cuda: { linux: { url, sha256: digest, bytes: bytes.length, version } }
    })
  )
}

/** The status once the pack reaches `phase`, as the app hears it (onPerformancePackChanged). */
async function settled(
  phase: 'installed' | 'failed'
): Promise<Awaited<ReturnType<(typeof import('../performance-pack'))['performancePackStatus']>>> {
  const { onPerformancePackChanged, performancePackStatus } = await import('../performance-pack')
  return new Promise((resolve) => {
    const check = (status: ReturnType<typeof performancePackStatus>): void => {
      if (status.phase === phase) resolve(status)
    }
    onPerformancePackChanged(check)
    check(performancePackStatus())
  })
}

/** The app starts, on a temp profile that also holds the bundled manifest: the real runtime config. */
async function startApp(): Promise<void> {
  vi.resetModules()
  ;(await import('../runtime-env')).configureRuntime({
    dataDir: fixture.root,
    resourceDirs: [fixture.root]
  })
}

beforeEach(async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'ogad-pack-test-'))
  await startApp()
  fixture.driver = true
  fixture.driverVersion = null
  originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  originalArch = Object.getOwnPropertyDescriptor(process, 'arch')
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  // The pack carries x64 engines only.
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await host?.close()
  host = undefined
  delete process.env.OFFGRID_PERFORMANCE_PACK_BIN
  if (originalLibraryPath === undefined) delete process.env.LD_LIBRARY_PATH
  else process.env.LD_LIBRARY_PATH = originalLibraryPath
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
  if (originalArch) Object.defineProperty(process, 'arch', originalArch)
  fs.rmSync(fixture.root, { recursive: true, force: true })
})

describe('optional NVIDIA performance pack', () => {
  it('offers no download on an arm64 machine', async () => {
    manifest(archive())
    Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
    const pack = await import('../performance-pack')
    expect(pack.performancePackStatus().phase).toBe('unavailable')
  })

  it('offers no download without a pinned manifest or an NVIDIA driver', async () => {
    const pack = await import('../performance-pack')
    expect(pack.performancePackStatus().phase).toBe('unavailable')
    const bytes = archive()
    manifest(bytes)
    fixture.driver = false
    expect(pack.performancePackStatus().phase).toBe('not-needed')
    expect(pack.startPerformancePack().phase).toBe('not-needed')
  })

  it('rejects a manifest that points outside the approved download host', async () => {
    const bytes = archive()
    manifest(bytes)
    const manifestPath = path.join(fixture.root, 'performance-packs.json')
    const contents = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    contents.cuda.linux.url = 'https://example.com/untrusted.tar.gz'
    fs.writeFileSync(manifestPath, JSON.stringify(contents))
    const pack = await import('../performance-pack')
    expect(pack.performancePackStatus().phase).toBe('unavailable')
  })

  it('checks the hash, installs the archive, and activates the verified bin root', async () => {
    const bytes = archive()
    manifest(bytes)
    const host = await serve(bytes)
    const pack = await import('../performance-pack')
    expect(pack.performancePackStatus().phase).toBe('available')
    expect(pack.startPerformancePack().phase).toBe('downloading')
    const status = await settled('installed')
    expect(status.downloadedBytes).toBe(bytes.length)
    expect(status.device).toBe('Test GPU')
    expect(host.requests).toEqual([{ path: packPath, range: null }])
    expect(
      fs.existsSync(
        path.join(process.env.OFFGRID_PERFORMANCE_PACK_BIN!, 'llama-cuda', 'llama-server')
      )
    ).toBe(true)
    // The app never relaunches itself for the pack's libraries.
    expect(process.env.LD_LIBRARY_PATH ?? '').not.toContain('onnx-cuda')
    expect(pack.startPerformancePack().phase).toBe('installed')
  })

  it('does not offer the pack on a driver older than its floor', async () => {
    const bytes = archive()
    manifest(bytes)
    fixture.driverVersion = '515.65.01'
    await (await import('../nvidia-driver')).refreshNvidiaDriverVersion()
    const pack = await import('../performance-pack')
    expect(pack.performancePackStatus()).toMatchObject({
      phase: 'driver-too-old',
      driver: '515.65.01',
      minDriver: '525.60.13'
    })
    expect(pack.startPerformancePack().phase).toBe('driver-too-old')
  })

  it('installs a complete archive already on disk without downloading it again', async () => {
    const bytes = archive()
    const hash = createHash('sha256').update(bytes).digest('hex')
    manifest(bytes, hash)
    const packRoot = path.join(
      fixture.root,
      'performance-packs',
      `cuda-${version}-${hash.slice(0, 12)}`
    )
    fs.mkdirSync(path.dirname(packRoot), { recursive: true })
    fs.writeFileSync(`${packRoot}.tar.gz.part`, bytes)
    const host = await serve(bytes)
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('installed')).device).toBe('Test GPU')
    expect(host.requests).toEqual([])
  })

  it('starts over after HTTP 416 instead of failing for good', async () => {
    const bytes = archive()
    const hash = createHash('sha256').update(bytes).digest('hex')
    manifest(bytes, hash)
    const packRoot = path.join(
      fixture.root,
      'performance-packs',
      `cuda-${version}-${hash.slice(0, 12)}`
    )
    fs.mkdirSync(path.dirname(packRoot), { recursive: true })
    fs.writeFileSync(`${packRoot}.tar.gz.part`, bytes.subarray(0, 10))
    const host = await serve(bytes, 'refuse-416')
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('installed')).bytes).toBe(bytes.length)
    expect(host.requests).toEqual([
      { path: packPath, range: 'bytes=10-' },
      { path: packPath, range: null }
    ])
  })

  it('replaces a partial file larger than the pack', async () => {
    const bytes = archive()
    const hash = createHash('sha256').update(bytes).digest('hex')
    manifest(bytes, hash)
    const packRoot = path.join(
      fixture.root,
      'performance-packs',
      `cuda-${version}-${hash.slice(0, 12)}`
    )
    fs.mkdirSync(path.dirname(packRoot), { recursive: true })
    fs.writeFileSync(`${packRoot}.tar.gz.part`, Buffer.concat([bytes, Buffer.from('extra')]))
    const host = await serve(bytes)
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('installed')).bytes).toBe(bytes.length)
    expect(host.requests).toEqual([{ path: packPath, range: null }])
  })

  it('keeps the files out of use when the GPU does not start with them', async () => {
    const bytes = archive(true, false)
    manifest(bytes)
    await serve(bytes)
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('failed')).error).toMatch(/GPU did not start/)
    expect(process.env.OFFGRID_PERFORMANCE_PACK_BIN).toBeUndefined()
  })

  it('waits for the internet and carries on by itself when it is back', async () => {
    const bytes = archive()
    manifest(bytes)
    const failures = [
      Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }),
      new TypeError('terminated')
    ]
    const host = await startFakeDownloadHost({ [packPath]: { bytes, range: 'honest' } })
    const reach = host.fetchFor(PACK_ORIGIN)
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      const failure = failures.shift()
      if (failure) throw failure
      return reach(...args)
    })
    const pack = await import('../performance-pack')
    const said: (string | undefined)[] = []
    pack.onPerformancePackChanged((status) => said.push(status.waiting))
    pack.startPerformancePack()
    await vi.waitFor(
      () => expect(said).toContain('Waiting for the internet. It carries on by itself.'),
      5_000
    )
    expect(pack.performancePackStatus()).toMatchObject({ phase: 'downloading' })
    const done = await settled('installed')
    expect(done.waiting).toBeUndefined()
    expect(done.error).toBeUndefined()
    await host.close()
  }, 40_000)

  it('pauses at once while it waits for the internet', async () => {
    manifest(archive())
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    })
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    await vi.waitFor(() => expect(pack.performancePackStatus().waiting).toBeDefined())
    pack.pausePerformancePack()
    await vi.waitFor(() => expect(pack.performancePackStatus().phase).toBe('paused'))
    expect(pack.performancePackStatus().waiting).toBeUndefined()
  })

  it('rejects an archive with the wrong hash and removes the partial file', async () => {
    const bytes = archive()
    manifest(bytes, '0'.repeat(64))
    await serve(bytes)
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    const status = await settled('failed')
    expect(status.error).toMatch(/damaged/)
    expect(process.env.OFFGRID_PERFORMANCE_PACK_BIN).toBeUndefined()
    expect(fs.readdirSync(path.join(fixture.root, 'performance-packs'))).toEqual([])
  })

  it('rejects a Linux pack without the CUDA speech libraries', async () => {
    const bytes = archive(false)
    manifest(bytes)
    await serve(bytes)
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('failed')).error).toMatch(/CUDA speech libraries/)
  })

  it('resumes a partial download only from the requested byte', async () => {
    const bytes = archive()
    const hash = createHash('sha256').update(bytes).digest('hex')
    manifest(bytes, hash)
    const packRoot = path.join(
      fixture.root,
      'performance-packs',
      `cuda-${version}-${hash.slice(0, 12)}`
    )
    fs.mkdirSync(path.dirname(packRoot), { recursive: true })
    const prefix = Math.floor(bytes.length / 2)
    fs.writeFileSync(`${packRoot}.tar.gz.part`, bytes.subarray(0, prefix))
    const host = await serve(bytes)
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('installed')).bytes).toBe(bytes.length)
    expect(host.requests).toEqual([{ path: packPath, range: `bytes=${prefix}-` }])
  })

  /** A pack whose first half is already on disk, as a download cut off part way leaves it. */
  function halfDownloaded(bytes: Buffer): number {
    const hash = createHash('sha256').update(bytes).digest('hex')
    manifest(bytes, hash)
    const part = path.join(
      fixture.root,
      'performance-packs',
      `cuda-${version}-${hash.slice(0, 12)}.tar.gz.part`
    )
    fs.mkdirSync(path.dirname(part), { recursive: true })
    const prefix = Math.floor(bytes.length / 2)
    fs.writeFileSync(part, bytes.subarray(0, prefix))
    return prefix
  }

  it('shows a part already on disk as a paused download after a restart', async () => {
    const bytes = archive()
    const prefix = halfDownloaded(bytes)
    const pack = await import('../performance-pack')
    const status = pack.performancePackStatus()
    expect(status.phase).toBe('paused')
    expect(status.downloadedBytes).toBe(prefix)
  })

  it('asks again when a resume is answered with the whole file, keeping the part on disk', async () => {
    // A CDN cache miss answers `Range: bytes=N-` with 200 and the whole file. Writing that over
    // the part threw away 6.7 GB of a 7.3 GB pack on every resume.
    const bytes = archive()
    const prefix = halfDownloaded(bytes)
    const host = await serve(bytes, 'honest', { wholeFileAnswers: 1 })
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('installed')).bytes).toBe(bytes.length)
    expect(host.requests).toEqual([
      { path: packPath, range: `bytes=${prefix}-` },
      { path: packPath, range: `bytes=${prefix}-` }
    ])
  })

  it('reads past the part on disk when the server never resumes', async () => {
    const bytes = archive()
    const prefix = halfDownloaded(bytes)
    const host = await serve(bytes, 'honest', { wholeFileAnswers: 100 })
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('installed')).bytes).toBe(bytes.length)
    expect(host.requests.every((request) => request.range === `bytes=${prefix}-`)).toBe(true)
  })

  it('resumes by itself when the connection drops part way', async () => {
    const bytes = archive()
    manifest(bytes)
    const cut = Math.floor(bytes.length / 3)
    const host = await serve(bytes, 'honest', { dropAfter: cut })
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('installed')).bytes).toBe(bytes.length)
    expect(host.requests).toEqual([
      { path: packPath, range: null },
      { path: packPath, range: `bytes=${cut}-` }
    ])
  }, 20_000)

  it('rejects a response with the wrong resume range', async () => {
    const bytes = archive()
    const hash = createHash('sha256').update(bytes).digest('hex')
    manifest(bytes, hash)
    const packRoot = path.join(
      fixture.root,
      'performance-packs',
      `cuda-${version}-${hash.slice(0, 12)}`
    )
    fs.mkdirSync(path.dirname(packRoot), { recursive: true })
    const prefix = Math.floor(bytes.length / 2)
    fs.writeFileSync(`${packRoot}.tar.gz.part`, bytes.subarray(0, prefix))
    await serve(bytes, 'wrong-range')
    const pack = await import('../performance-pack')
    pack.startPerformancePack()
    expect((await settled('failed')).error).toMatch(/invalid resume range/)
    expect(fs.statSync(`${packRoot}.tar.gz.part`).size).toBe(prefix)
  })

  describe('Kev, which an older pack brought and the new one does not', () => {
    const parent = (): string => path.join(fixture.root, 'performance-packs')
    const pythonIn = (folder: string): string => path.join(folder, 'python', 'bin', 'python3')
    const olderPack = (): string => {
      const pack = path.join(parent(), 'cuda-2026-10-13-v1-0123456789ab')
      const python = pythonIn(path.join(pack, 'bin', 'kev-runtime'))
      fs.mkdirSync(path.dirname(python), { recursive: true })
      fs.writeFileSync(python, 'python')
      fs.writeFileSync(path.join(pack, 'verified.sha256'), 'x')
      return pack
    }

    it('keeps its Python through the update and after the older pack is removed', async () => {
      const older = olderPack()
      const bytes = archive()
      manifest(bytes)
      await serve(bytes)
      const pack = await import('../performance-pack')
      const found = (): string[] =>
        pack
          .keptKevRuntimes()
          .map(pythonIn)
          .filter((file) => fs.existsSync(file))
      pack.startPerformancePack()
      await settled('installed')
      await vi.waitFor(() => expect(pack.installedPerformancePackBin()).not.toContain(older))
      expect(found()).toHaveLength(1)
      await startApp()
      const again = await import('../performance-pack')
      again.activateInstalledPerformancePack()
      expect(fs.existsSync(older)).toBe(false)
      const kept = again
        .keptKevRuntimes()
        .map(pythonIn)
        .filter((file) => fs.existsSync(file))
      expect(kept).toEqual([pythonIn(path.join(parent(), 'kev-runtime'))])
      // And once more: nothing removes it later.
      again.activateInstalledPerformancePack()
      expect(fs.existsSync(kept[0]!)).toBe(true)
    })
  })

  it("removes an older pack's unfinished download", async () => {
    const parent = path.join(fixture.root, 'performance-packs')
    fs.mkdirSync(parent, { recursive: true })
    fs.writeFileSync(
      path.join(parent, 'cuda-2026-11-15-scribe-r1-d356061371d8.tar.gz.part'),
      'half a download'
    )

    const { activateInstalledPerformancePack } = await import('../performance-pack')
    activateInstalledPerformancePack()

    // The download is a file with no marker inside; treating it as a folder left it behind.
    expect(fs.readdirSync(parent)).toEqual([])
  })
})
