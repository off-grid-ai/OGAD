/**
 * The engine updater against a real HTTP store and a real data folder. Only the store is local:
 * it serves a signed index and content-addressed files exactly as the runtime store does.
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createEngineUpdater, type EngineUpdater } from '../engine-updates'
import { binRoots, engineBuild, engineFolderDir } from '../runtime-env'
import type { EngineRelease, ShippedEnginePins } from '../../shared/engine-updates'
import enginePins from '../../../resources/engine-pins.json'

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')

let server: http.Server
let base: string
let routes: Map<string, Buffer>
let requested: string[]
let dataDir: string
let packBin: string
let enabled: boolean
let stalledFile: 'headers' | 'body' | null

const RUNTIME = Buffer.from('cuda runtime library bytes')

function engineScript(version: string, exitCode = 0): Buffer {
  return Buffer.from(`#!/bin/sh\necho "version: ${version}"\nexit ${exitCode}\n`)
}

function publish(
  releases: { version: string; server: Buffer }[],
  signWith = keys.privateKey
): void {
  routes = new Map()
  const engines: EngineRelease[] = releases.map(({ version, server: body }) => {
    routes.set(`/files/${sha(body)}`, body)
    routes.set(`/files/${sha(RUNTIME)}`, RUNTIME)
    return {
      id: 'llama-cuda',
      version,
      smokeTest: 'llama-cuda/llama-server',
      files: [
        { path: 'llama-cuda/llama-server', sha256: sha(body), size: body.length, mode: 0o755 },
        { path: 'cuda-runtime/libcudart.so.12', sha256: sha(RUNTIME), size: RUNTIME.length }
      ],
      links: [{ path: 'llama-cuda/libllama.so', target: 'llama-server' }]
    }
  })
  const index = Buffer.from(JSON.stringify({ schemaVersion: 1, platform: 'linux', engines }))
  routes.set('/index.json', index)
  routes.set('/index.json.sig', Buffer.from(sign(null, index, signWith).toString('base64')))
}

function updater(
  fileIdleTimeoutMs?: number,
  shippedPins?: ShippedEnginePins,
  prove?: (engineDir: string) => Promise<void>
): EngineUpdater {
  return createEngineUpdater({
    platform: 'linux',
    dataDir: () => dataDir,
    appVersion: () => '0.0.56',
    shippedPins,
    prove,
    enabled: () => enabled,
    setEnabled: (value) => {
      enabled = value
    },
    hasNvidiaGpu: () => true,
    packBin: () => packBin || null,
    indexUrl: () => `${base}/index.json`,
    fileUrl: (hash) => `${base}/files/${hash}`,
    publicKey,
    fileIdleTimeoutMs
  })
}

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-updates-'))
  packBin = path.join(dataDir, 'pack', 'bin')
  fs.mkdirSync(path.join(packBin, 'cuda-runtime'), { recursive: true })
  fs.writeFileSync(path.join(packBin, 'cuda-runtime', 'libcudart.so.12'), RUNTIME)
  enabled = true
  stalledFile = null
  requested = []
  routes = new Map()
  server = http.createServer((req, res) => {
    requested.push(req.url ?? '')
    const body = routes.get(req.url ?? '')
    if (!body) {
      res.writeHead(404).end()
      return
    }
    if (stalledFile && req.url?.startsWith('/files/')) {
      if (stalledFile === 'body') {
        res.writeHead(200, { 'content-length': body.length })
        res.write(body.subarray(0, 1))
      }
      return
    }
    res.writeHead(200, { 'content-length': body.length }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterEach(async () => {
  delete process.env.OFFGRID_ENGINE_ROOTS
  await new Promise<void>((resolve) => server.close(() => resolve()))
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe('engine updates', () => {
  it('downloads no CUDA engine when the CUDA pack was not installed', async () => {
    packBin = ''
    publish([{ version: 'b11551', server: engineScript('b11551') }])
    expect((await updater().check()).installed).toEqual({})
    expect(requested.filter((url) => url.startsWith('/files/'))).toEqual([])
  })

  it.each(['headers', 'body'] as const)('recovers after a file stalls at %s', async (stage) => {
    publish([{ version: 'b11551', server: engineScript('b11551') }])
    stalledFile = stage
    const engines = updater(150)
    expect((await engines.check()).phase).toBe('failed')
    expect(fs.readdirSync(path.join(dataDir, 'engines', 'files'))).toEqual([])
    stalledFile = null
    expect((await engines.check()).installed).toEqual({ 'llama-cuda': 'b11551' })
  })

  it.skipIf(!fs.existsSync('/dev/full'))(
    'reports a full disk as a failed update, and installs once there is room',
    async () => {
      const body = engineScript('b11551')
      publish([{ version: 'b11551', server: body }])
      // /dev/full refuses every write with the real "no space left on device" error.
      const files = path.join(dataDir, 'engines', 'files')
      fs.mkdirSync(files, { recursive: true })
      fs.symlinkSync('/dev/full', path.join(files, `${sha(body)}.partial`))
      const engines = updater()
      const status = await engines.check()
      expect(status.phase).toBe('failed')
      expect(status.error).toMatch(/ENOSPC/)
      expect((await engines.check()).installed).toEqual({ 'llama-cuda': 'b11551' })
    }
  )

  it('never installs, or runs ahead of the app, a store llama.cpp older than the one the app ships', async () => {
    publish([{ version: 'b11551', server: engineScript('b11551') }])
    expect((await updater().check()).installed).toEqual({ 'llama-cuda': 'b11551' })

    // The app was updated to one that ships a newer llama.cpp: the store's older one stays out of the way.
    const newer = updater(undefined, { llama: 'b13741-ogai1' })
    expect(newer.activeRoots()).toEqual([])
    expect((await newer.check()).phase).toBe('up-to-date')
    expect(newer.activeRoots()).toEqual([])
  })

  it('never puts a stock llama.cpp ahead of the fork build the app ships, even a newer one', async () => {
    publish([{ version: 'b13743', server: engineScript('b13743') }])
    const fork = updater(undefined, { llama: 'b13741-ogai1' })
    expect((await fork.check()).installed).toEqual({})
    expect(fork.activeRoots()).toEqual([])

    publish([{ version: 'b13750-ogai1', server: engineScript('b13750') }])
    expect((await fork.check()).installed).toEqual({ 'llama-cuda': 'b13750-ogai1' })
    expect(fork.activeRoots()).toHaveLength(1)
  })

  it('installs a signed engine, reuses the pack’s identical files, and searches it first', async () => {
    publish([{ version: 'b11551', server: engineScript('b11551') }])
    const engines = updater()
    const status = await engines.check()

    expect(status.phase).toBe('up-to-date')
    expect(status.installed).toEqual({ 'llama-cuda': 'b11551' })
    const [folder] = engines.activeRoots()
    expect(folder).toBe(path.join(dataDir, 'engines', 'linux-llama-cuda-b11551'))
    expect(process.env.OFFGRID_ENGINE_ROOTS).toBe(folder)
    expect(
      engineBuild(path.join(dataDir, 'engines', 'linux-llama-cuda-b11551', 'llama-server'))
    ).toBe('llama-cuda-b11551')
    // An engine the app shipped with names the pin it was built at.
    expect(engineBuild('/opt/app/resources/bin/llama/llama-server')).toBe(
      `llama-${enginePins.llama.ref}`
    )
    expect(engineBuild('/opt/app/resources/bin/llama-openvino/llama-server.exe')).toBe(
      `llama-openvino-${enginePins.llamaOpenvino.ref}`
    )
    expect(engineBuild('/opt/app/resources/bin/tools/helper')).toBe('app')
    expect(fs.readFileSync(path.join(folder!, 'cuda-runtime', 'libcudart.so.12'))).toEqual(RUNTIME)
    expect(fs.readlinkSync(path.join(folder!, 'llama-cuda', 'libllama.so'))).toBe('llama-server')
    expect(fs.statSync(path.join(folder!, 'llama-cuda', 'llama-server')).mode & 0o111).not.toBe(0)
    // The runtime library already sat in the pack, so only the engine itself was downloaded.
    expect(requested.filter((url) => url.startsWith('/files/'))).toEqual([
      `/files/${sha(engineScript('b11551'))}`
    ])
  })

  it('installs our one-core engines as one folder, reusing the pack’s CUDA libraries, and the app finds it', async () => {
    const body = engineScript('b13705')
    const config = Buffer.from(JSON.stringify({ backend: 'cuda', models: [] }))
    const release: EngineRelease = {
      id: 'ogai-cuda',
      version: 'b13705-ogai2',
      requires: 'nvidia',
      smokeTest: 'engine/bin/llama-cuda/llama-server',
      files: [
        { path: 'engine/engine.json', sha256: sha(config), size: config.length },
        {
          path: 'engine/bin/llama-cuda/llama-server',
          sha256: sha(body),
          size: body.length,
          mode: 0o755
        },
        {
          path: 'engine/bin/cuda-runtime/libcudart.so.12',
          sha256: sha(RUNTIME),
          size: RUNTIME.length
        }
      ]
    }
    const index = Buffer.from(
      JSON.stringify({ schemaVersion: 1, platform: 'linux', engines: [release] })
    )
    routes.set('/index.json', index)
    routes.set(
      '/index.json.sig',
      Buffer.from(sign(null, index, keys.privateKey).toString('base64'))
    )
    routes.set(`/files/${sha(config)}`, config)
    routes.set(`/files/${sha(body)}`, body)

    expect(engineFolderDir()).toBeNull()
    expect((await updater().check()).installed).toEqual({ 'ogai-cuda': 'b13705-ogai2' })
    const folder = path.join(dataDir, 'engines', 'linux-ogai-cuda-b13705-ogai2', 'engine')
    expect(engineFolderDir()).toBe(folder)
    expect(binRoots()[0]).toBe(path.join(folder, 'bin'))
    // The CUDA library came from the pack: it is in place, and was never asked for.
    expect(fs.readFileSync(path.join(folder, 'bin', 'cuda-runtime', 'libcudart.so.12'))).toEqual(
      RUNTIME
    )
    expect(requested).not.toContain(`/files/${sha(RUNTIME)}`)
  })

  it('leaves an on-demand engine in the store until a person adds it, even with updates off, and updates it after', async () => {
    const serve = (version: string): { lemond: Buffer; config: Buffer } => {
      const lemond = engineScript(version)
      const config = Buffer.from(JSON.stringify({ serves: ['mlx'], chip: 'metal' }))
      const release: EngineRelease = {
        id: 'ogai-metal',
        version,
        onDemand: true,
        smokeTest: 'engine/lemond',
        files: [
          { path: 'engine/engine.json', sha256: sha(config), size: config.length },
          { path: 'engine/lemond', sha256: sha(lemond), size: lemond.length, mode: 0o755 }
        ]
      }
      const index = Buffer.from(
        JSON.stringify({ schemaVersion: 1, platform: 'linux', engines: [release] })
      )
      routes.set('/index.json', index)
      routes.set(
        '/index.json.sig',
        Buffer.from(sign(null, index, keys.privateKey).toString('base64'))
      )
      routes.set(`/files/${sha(config)}`, config)
      routes.set(`/files/${sha(lemond)}`, lemond)
      return { lemond, config }
    }
    const first = serve('lemonade-1')
    const engines = updater()
    expect((await engines.check()).installed).toEqual({})
    expect(requested).not.toContain(`/files/${sha(first.lemond)}`)

    enabled = false
    const seen: number[] = []
    let waited = false
    // A store check is still running when the person presses Add: the add says it waits, then goes on.
    const checking = engines.check()
    await engines.add(
      'ogai-metal',
      (percent) => seen.push(percent),
      () => (waited = true)
    )
    await checking
    expect(waited).toBe(true)
    expect(engines.status().installed).toEqual({ 'ogai-metal': 'lemonade-1' })
    expect(seen.at(-1)).toBe(100)
    expect(engineFolderDir()).toBe(
      path.join(dataDir, 'engines', 'linux-ogai-metal-lemonade-1', 'engine')
    )

    enabled = true
    serve('lemonade-2')
    expect((await engines.check()).installed).toEqual({ 'ogai-metal': 'lemonade-2' })
  })

  it('leaves an Intel Mac on the engines that came with the app: the store’s Mac engines are for Apple silicon', async () => {
    publish([{ version: 'b11551', server: engineScript('b11551') }])
    const intel = createEngineUpdater({
      platform: 'darwin',
      arch: 'x64',
      dataDir: () => dataDir,
      appVersion: () => '0.0.56',
      enabled: () => true,
      setEnabled: () => {},
      hasNvidiaGpu: () => false,
      packBin: () => null,
      indexUrl: () => `${base}/index.json`,
      fileUrl: (hash) => `${base}/files/${hash}`,
      publicKey
    })
    expect((await intel.check()).phase).toBe('unsupported')
    expect(requested).toEqual([])

    // A profile moved over from an Apple silicon Mac brings that Mac's engines with it.
    const engines = path.join(dataDir, 'engines')
    const folder = 'darwin-ogai-metal-r1'
    fs.mkdirSync(path.join(engines, folder), { recursive: true })
    const record = { platform: 'darwin', engines: { 'ogai-metal': { version: 'r1', folder } } }
    fs.writeFileSync(path.join(engines, 'installed.json'), JSON.stringify(record))
    expect(intel.activeRoots()).toEqual([])
  })

  it('says so when a person adds an engine the store does not have', async () => {
    publish([])
    await expect(updater().add('ogai-metal')).rejects.toThrow('no such engine')
  })

  it('downloads a file once when several engines in a release carry it', async () => {
    const body = engineScript('b13705')
    const core = Buffer.from('the core every engine is built on')
    const release: EngineRelease = {
      id: 'ogai-vulkan',
      version: 'b13705-ogai2',
      smokeTest: 'engine/bin/llama/llama-server',
      files: [
        {
          path: 'engine/bin/llama/llama-server',
          sha256: sha(body),
          size: body.length,
          mode: 0o755
        },
        { path: 'engine/bin/llama/libggml.so', sha256: sha(core), size: core.length },
        { path: 'engine/bin/sd/libggml.so', sha256: sha(core), size: core.length }
      ]
    }
    const index = Buffer.from(
      JSON.stringify({ schemaVersion: 1, platform: 'linux', engines: [release] })
    )
    routes.set('/index.json', index)
    routes.set(
      '/index.json.sig',
      Buffer.from(sign(null, index, keys.privateKey).toString('base64'))
    )
    routes.set(`/files/${sha(core)}`, core)
    routes.set(`/files/${sha(body)}`, body)

    expect((await updater().check()).phase).toBe('up-to-date')
    const bin = path.join(dataDir, 'engines', 'linux-ogai-vulkan-b13705-ogai2', 'engine', 'bin')
    for (const engine of ['llama', 'sd'])
      expect(fs.readFileSync(path.join(bin, engine, 'libggml.so'))).toEqual(core)
    expect(requested.filter((url) => url === `/files/${sha(core)}`)).toHaveLength(1)
  })

  it('gives each machine one of our engines, and the CUDA one leads once its pack arrives', async () => {
    const ours = (chip: 'cuda' | 'vulkan'): EngineRelease => {
      const config = Buffer.from(JSON.stringify({ backend: chip, models: [] }))
      const body = engineScript(chip)
      const program = `engine/bin/llama${chip === 'cuda' ? '-cuda' : ''}/llama-server`
      routes.set(`/files/${sha(config)}`, config)
      routes.set(`/files/${sha(body)}`, body)
      return {
        id: `ogai-${chip}`,
        version: 'b13705-ogai2',
        smokeTest: program,
        ...(chip === 'cuda' ? { requires: 'nvidia' } : { skipOn: 'nvidia' }),
        files: [
          { path: 'engine/engine.json', sha256: sha(config), size: config.length },
          { path: program, sha256: sha(body), size: body.length, mode: 0o755 }
        ]
      }
    }
    const index = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        platform: 'linux',
        engines: [ours('vulkan'), ours('cuda')]
      })
    )
    routes.set('/index.json', index)
    routes.set(
      '/index.json.sig',
      Buffer.from(sign(null, index, keys.privateKey).toString('base64'))
    )
    const pack = packBin
    const chip = (): unknown =>
      JSON.parse(fs.readFileSync(path.join(engineFolderDir()!, 'engine.json'), 'utf8')).backend

    packBin = ''
    expect((await updater().check()).installed).toEqual({ 'ogai-vulkan': 'b13705-ogai2' })
    expect(chip()).toBe('vulkan')

    packBin = pack
    await updater().check()
    expect(chip()).toBe('cuda')

    fs.rmSync(path.join(dataDir, 'engines'), { recursive: true })
    expect((await updater().check()).installed).toEqual({ 'ogai-cuda': 'b13705-ogai2' })
  })

  it('refuses an index signed by another key and installs nothing', async () => {
    publish(
      [{ version: 'b11551', server: engineScript('b11551') }],
      generateKeyPairSync('ed25519').privateKey
    )
    const engines = updater()
    const status = await engines.check()

    expect(status.phase).toBe('failed')
    expect(status.error).toMatch(/signature/)
    expect(engines.activeRoots()).toEqual([])
    expect(requested.some((url) => url.startsWith('/files/'))).toBe(false)
  })

  it('reports up to date without an error when the store publishes no index for the platform', async () => {
    const engines = updater()
    const status = await engines.check()

    expect(status.phase).toBe('up-to-date')
    expect(status.error).toBeUndefined()
    expect(status.installed).toEqual({})
    expect(requested.some((url) => url.startsWith('/files/'))).toBe(false)
  })

  it('keeps the current engine when the new one does not start', async () => {
    publish([{ version: 'b11551', server: engineScript('b11551') }])
    const engines = updater()
    await engines.check()
    publish([{ version: 'b11600', server: engineScript('b11600', 1) }])
    const status = await engines.check()

    expect(status.phase).toBe('failed')
    expect(status.error).toMatch(/did not start/)
    expect(status.installed).toEqual({ 'llama-cuda': 'b11551' })
    expect(engines.activeRoots()).toEqual([
      path.join(dataDir, 'engines', 'linux-llama-cuda-b11551')
    ])
    expect(
      fs.readdirSync(path.join(dataDir, 'engines')).some((name) => name.startsWith('.staging'))
    ).toBe(false)
  })

  it('keeps the current engine when the new one can not answer, and does not fetch that one again', async () => {
    const folder = (version: string): void => {
      const config = Buffer.from(JSON.stringify({ backend: 'vulkan', models: [], version }))
      const release: EngineRelease = {
        id: 'ogai-vulkan',
        version,
        smokeTest: 'engine/lemond',
        files: [
          { path: 'engine/engine.json', sha256: sha(config), size: config.length },
          {
            path: 'engine/lemond',
            sha256: sha(engineScript(version)),
            size: engineScript(version).length,
            mode: 0o755
          }
        ]
      }
      const index = Buffer.from(
        JSON.stringify({ schemaVersion: 1, platform: 'linux', engines: [release] })
      )
      routes = new Map([
        ['/index.json', index],
        ['/index.json.sig', Buffer.from(sign(null, index, keys.privateKey).toString('base64'))],
        [`/files/${sha(config)}`, config],
        [`/files/${sha(engineScript(version))}`, engineScript(version)]
      ])
    }
    const engines = updater(undefined, undefined, async (dir) => {
      if (fs.readFileSync(path.join(dir, 'engine.json'), 'utf8').includes('b13800'))
        throw new Error('it gave an empty answer')
    })
    folder('b13750-ogai1')
    expect((await engines.check()).installed).toEqual({ 'ogai-vulkan': 'b13750-ogai1' })

    folder('b13800-ogai1')
    const status = await engines.check()
    expect(status.error).toMatch(/did not answer: it gave an empty answer/)
    expect(status.installed).toEqual({ 'ogai-vulkan': 'b13750-ogai1' })
    requested = []
    expect((await engines.check()).phase).toBe('up-to-date')
    expect(requested.filter((url) => url.startsWith('/files/'))).toEqual([])

    folder('b13801-ogai1')
    expect((await engines.check()).installed).toEqual({ 'ogai-vulkan': 'b13801-ogai1' })
  })

  it('keeps the previous release for rollback and removes older ones', async () => {
    const engines = updater()
    for (const version of ['b11551', 'b11600', 'b11700']) {
      publish([{ version, server: engineScript(version) }])
      await engines.check()
    }
    const folders = fs
      .readdirSync(path.join(dataDir, 'engines'))
      .filter((name) => name.startsWith('linux-'))
    expect(folders.sort()).toEqual(['linux-llama-cuda-b11600', 'linux-llama-cuda-b11700'])
    expect(engines.status().installed).toEqual({ 'llama-cuda': 'b11700' })
  })

  it('clears what an app closed mid-install left behind', async () => {
    const left = path.join(dataDir, 'engines', '.staging-linux-llama-cuda-b11551')
    fs.mkdirSync(left, { recursive: true })
    fs.writeFileSync(path.join(left, 'half'), 'x')
    publish([{ version: 'b11600', server: engineScript('b11600') }])
    await updater().check()
    expect(fs.existsSync(left)).toBe(false)
  })

  it('downloads only what changed when a new release keeps most files', async () => {
    const engines = updater()
    publish([{ version: 'b11551', server: engineScript('b11551') }])
    await engines.check()
    fs.rmSync(path.join(packBin, 'cuda-runtime'), { recursive: true })
    requested = []
    publish([{ version: 'b11600', server: engineScript('b11600') }])
    await engines.check()

    expect(requested.filter((url) => url.startsWith('/files/'))).toEqual([
      `/files/${sha(engineScript('b11600'))}`
    ])
    expect(fs.existsSync(path.join(dataDir, 'engines', 'files'))).toBe(false)
  })

  it('does not contact the store while the setting is off, and checks when it is turned on', async () => {
    enabled = false
    publish([{ version: 'b11551', server: engineScript('b11551') }])
    const engines = updater()

    expect((await engines.check()).phase).toBe('disabled')
    expect(requested).toEqual([])
    const status = await engines.setEnabled(true)
    expect(status.installed).toEqual({ 'llama-cuda': 'b11551' })
  })
})
