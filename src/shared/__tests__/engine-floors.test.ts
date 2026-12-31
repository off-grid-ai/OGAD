import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyEngineFloors } from '../../../scripts/engine-floors.mjs'
import {
  enginesToInstall,
  downgradesShippedEngine,
  parseEngineIndex,
  type EngineRelease
} from '../engine-updates'

// An engine that moves with app code gets a floor in its pin; staging and publishing carry it into
// the signed index; an older app then skips it. Staging and publishing run as the real scripts
// (publish with --dry-run, which prints the release instead of uploading it).
const root = path.resolve(__dirname, '../../..')
const repoPins = JSON.parse(fs.readFileSync(path.join(root, 'resources/engine-pins.json'), 'utf8'))
const basePins = { ...repoPins, llama: { ...repoPins.llama, ref: 'b100' } }
const headPins = { ...repoPins, llama: { ...repoPins.llama, ref: 'b200' } }
delete basePins.llama.minApp
delete headPins.llama.minApp

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** Stage the Linux llama engine from these pins and publish it (dry run): the release the index gets. */
function publishedLlama(pins: object): unknown {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-floors-'))
  temps.push(work)
  fs.mkdirSync(path.join(work, 'bin/llama'), { recursive: true })
  fs.writeFileSync(path.join(work, 'bin/llama/llama-server'), 'server', { mode: 0o755 })
  fs.writeFileSync(path.join(work, 'pins.json'), JSON.stringify(pins))
  const node = (...args: string[]): string =>
    execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8', stdio: 'pipe' })
  node(
    'scripts/stage-engines.mjs',
    ...['--platform', 'linux', '--bin', path.join(work, 'bin'), '--out', path.join(work, 'out')],
    ...['--pins', path.join(work, 'pins.json')]
  )
  const out = node(
    'scripts/publish-engine.mjs',
    ...['--platform', 'linux', '--dir', path.join(work, 'out/llama'), '--dry-run']
  )
  return JSON.parse(out.slice(out.indexOf('{')))
}

/** Publish the Linux CUDA pack of this manifest (dry run): the entry the index gets. */
function publishedPack(manifest: object): unknown {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-floors-'))
  temps.push(work)
  const file = path.join(work, 'packs.json')
  fs.writeFileSync(file, JSON.stringify(manifest))
  const args = ['--platform', 'linux', '--pack', file, '--dry-run']
  const out = execFileSync(process.execPath, ['scripts/publish-engine.mjs', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'pipe'
  })
  return JSON.parse(out)
}

describe('engine floors', () => {
  it('floors an engine that moved with app code, and the published index carries it', () => {
    const { pins, floors } = applyEngineFloors({
      basePins,
      headPins,
      changedFiles: ['resources/engine-pins.json', 'src/main/llama-server-args.ts'],
      appVersion: '0.0.70'
    })
    expect(floors).toEqual({ llama: '0.0.70' })
    expect(publishedLlama(pins)).toMatchObject({
      id: 'llama',
      version: 'b200',
      minAppVersion: '0.0.70'
    })
  })

  it('every engine and pack the store can get names the oldest app that runs it', () => {
    const packs = JSON.parse(
      fs.readFileSync(path.join(root, 'resources/performance-packs.json'), 'utf8')
    ).cuda
    for (const entry of [repoPins.llama, repoPins.sd, repoPins.whisper, packs.linux, packs.win32])
      expect(entry.minApp).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('refuses to stage or publish an engine or a pack without a floor', () => {
    expect(() => publishedLlama(headPins)).toThrow(/llama has no minApp/)
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, 'resources/performance-packs.json'), 'utf8')
    )
    expect(publishedPack(manifest)).toMatchObject({ minAppVersion: manifest.cuda.linux.minApp })
    delete manifest.cuda.linux.minApp
    expect(() => publishedPack(manifest)).toThrow(/CUDA pack has no minApp/)
  })

  it('a new pack goes only to apps at its floor; older ones keep the pack they know', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, 'resources/performance-packs.json'), 'utf8')
    )
    const flooredPack = publishedPack(manifest) as { version: string }
    const url = 'https://runtime.getoffgridai.co/desktop/cuda/linux/old.tar.gz'
    const performancePack = { ...flooredPack, version: 'old', url }
    const index = {
      schemaVersion: 1,
      platform: 'linux',
      engines: [],
      performancePack,
      flooredPack
    }
    const packFor = (app: string): string | undefined =>
      parseEngineIndex(index, 'linux', app)?.performancePack?.version
    expect(packFor('0.0.65')).toBe('old')
    expect(packFor('0.0.66')).toBe(flooredPack.version)
    expect(packFor('0.0.67-beta.218')).toBe(flooredPack.version)
  })

  it('adds no floor on a pins-only bump', () => {
    const { pins, floors } = applyEngineFloors({
      basePins,
      headPins,
      changedFiles: ['resources/engine-pins.json'],
      appVersion: '0.0.70'
    })
    expect(floors).toEqual({})
    expect(pins.llama).not.toHaveProperty('minApp')
  })

  it('does not count a test file as app code', () => {
    const { floors } = applyEngineFloors({
      basePins,
      headPins,
      changedFiles: ['resources/engine-pins.json', 'src/shared/__tests__/engine-floors.test.ts'],
      appVersion: '0.0.70'
    })
    expect(floors).toEqual({})
  })

  it('keeps an existing floor through a later pins-only bump', () => {
    const floored = { ...headPins, llama: { ...headPins.llama, minApp: '0.0.70' } }
    const next = { ...floored, llama: { ...floored.llama, ref: 'b300' } }
    const { pins } = applyEngineFloors({
      basePins: floored,
      headPins: next,
      changedFiles: ['resources/engine-pins.json'],
      appVersion: '0.0.71'
    })
    expect(pins.llama?.minApp).toBe('0.0.70')
  })

  it('an older app skips the floored engine; the floor version and newer install it', () => {
    const { pins } = applyEngineFloors({
      basePins,
      headPins,
      changedFiles: ['src/main/llama-server-args.ts'],
      appVersion: '0.0.70'
    })
    const index = parseEngineIndex(
      { schemaVersion: 1, platform: 'linux', engines: [publishedLlama(pins)] },
      'linux'
    )
    expect(index).not.toBeNull()
    const ids = (appVersion: string): string[] =>
      enginesToInstall(index!, {}, appVersion, { nvidia: false }).map((engine) => engine.id)
    expect(ids('0.0.69')).toEqual([])
    expect(ids('0.0.70')).toEqual(['llama'])
    expect(ids('0.0.71')).toEqual(['llama'])
  })
})

describe('a store llama.cpp below the one the app ships', () => {
  const release = (id: string, version: string): EngineRelease => ({
    id,
    version,
    smokeTest: 'llama/llama-server',
    files: []
  })
  const index = {
    schemaVersion: 1 as const,
    platform: 'linux' as const,
    engines: [
      release('llama', 'b13729'),
      release('llama-cpu', 'b13729'),
      release('llama-prism', 'prism-b12397-30256a2'),
      release('sd', 'master-1127-79dc7ca')
    ]
  }

  it('is not installed, so the newer engine the app carries keeps running', () => {
    const ids = (shipped?: string): string[] =>
      enginesToInstall(
        index,
        {},
        '0.0.66',
        { nvidia: false },
        shipped ? { llama: shipped } : undefined
      ).map(({ id }) => id)
    expect(ids('b13741-ogai1')).toEqual(['llama-prism', 'sd'])
    expect(ids('b13700')).toEqual(['llama', 'llama-cpu', 'llama-prism', 'sd'])
    expect(ids()).toEqual(['llama', 'llama-cpu', 'llama-prism', 'sd'])
  })

  it('is an older build, or a stock build over our fork whatever its number', () => {
    expect(
      downgradesShippedEngine({ id: 'llama-cuda', version: 'b13729' }, { llama: 'b13741-ogai1' })
    ).toBe(true)
    expect(
      downgradesShippedEngine({ id: 'llama-cuda', version: 'b13741' }, { llama: 'b13741-ogai1' })
    ).toBe(true)
    expect(
      downgradesShippedEngine({ id: 'llama', version: 'b13743' }, { llama: 'b13741-ogai1' })
    ).toBe(true)
    expect(
      downgradesShippedEngine({ id: 'llama', version: 'b13750-ogai1' }, { llama: 'b13741-ogai1' })
    ).toBe(false)
    expect(
      downgradesShippedEngine({ id: 'llama', version: 'b13741-ogai2' }, { llama: 'b13741-ogai1' })
    ).toBe(false)
    expect(downgradesShippedEngine({ id: 'llama', version: 'b13750' }, { llama: 'b13741' })).toBe(
      false
    )
    expect(
      downgradesShippedEngine(
        { id: 'llama-prism', version: 'prism-b12397-30256a2' },
        { llama: 'b13741-ogai1' }
      )
    ).toBe(false)
    expect(
      downgradesShippedEngine({ id: 'whisper', version: 'b1' }, { llama: 'b13741-ogai1' })
    ).toBe(false)
  })

  it('holds the picture and Whisper engines to the builds the app ships too', () => {
    const pins = { llama: 'b13747-ogai1', sd: 'master-1350-f8259ea', whisper: 'v1.9.5' }
    const older = (id: string, version: string): boolean =>
      downgradesShippedEngine({ id, version }, pins)
    expect(older('sd', 'master-1127-79dc7ca')).toBe(true)
    expect(older('sd-cuda', 'master-1127-79dc7ca')).toBe(true)
    expect(older('sd', 'master-1351-0a1b2c3')).toBe(false)
    expect(older('whisper-cpu', 'v1.9.4')).toBe(true)
    expect(older('whisper', 'v1.9.5')).toBe(false)
    expect(older('whisper', 'v1.10.0')).toBe(false)
  })

  it('is not downloaded again when it is the very build the app came with', () => {
    const pins = { llama: 'b13747-ogai1', whisper: 'v1.9.5' }
    const wanted = (
      version: string,
      nvidia = false,
      installed: Record<string, string> = {}
    ): string[] =>
      enginesToInstall(
        {
          ...index,
          engines: [release('whisper', version), release('whisper-cuda', version)]
        },
        installed,
        '0.0.66',
        { nvidia },
        pins
      ).map(({ id }) => id)
    expect(wanted('v1.9.5')).toEqual([])
    expect(wanted('v1.9.6')).toEqual(['whisper'])
    // The store takes back a build that turned out bad: the app's own replaces it.
    expect(wanted('v1.9.5', false, { whisper: 'v1.9.6' })).toEqual(['whisper'])
    expect(wanted('v1.9.5', false, { whisper: 'v1.9.5' })).toEqual([])
    // The app comes without the NVIDIA build, so that one is still worth its download.
    expect(wanted('v1.9.5', true)).toEqual(['whisper-cuda'])
  })

  it('compares the Intel NPU engine with its own pin, not the fork build', () => {
    const pins = { llama: 'b13747-ogai1', openvino: 'b13718' }
    // A newer stock OpenVINO build is an update for the NPU engine, whatever the fork's number.
    expect(downgradesShippedEngine({ id: 'llama-openvino', version: 'b13730' }, pins)).toBe(false)
    // An older one than the app ships for the NPU stays out of the way.
    expect(downgradesShippedEngine({ id: 'llama-openvino', version: 'b13700' }, pins)).toBe(true)
    // Every other llama engine is still held to the fork build.
    expect(downgradesShippedEngine({ id: 'llama-cuda', version: 'b13730' }, pins)).toBe(true)
  })
})
