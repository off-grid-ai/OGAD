import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { KEV_4B_ID, desktopCatalog } from '../models-manager'
import { stopOgai } from '../ogai'
import { installFakeLlamaEngine } from './harness/fake-llama-engine'
import { KEV_PYTHON, kevRuntimeAt, type KevStart } from './harness/fake-kev-runtime'

// The one fake in the Kev runtime tests: the runtime store, as a local HTTP server serving a
// small runtime archive for this computer. Everything the app and OGAI-E do with it is the real code.

export interface KevRuntimeStore {
  readonly data: string
  readonly archive: Buffer
  /** Where the runtime is once it was fetched. */
  readonly home: string
  /** The name of its folder there, and before the app used OGAI-E. */
  readonly folder: string
  /** Range headers of every archive request, in order. */
  readonly requests: { range?: string }[]
  /** Serve these bytes instead of the archive (a corrupted download). */
  serve(bytes: Buffer): void
  /** Answer every archive request with this status until `reset`. */
  respondWith(status: number): void
  /** How each Kev started from a fetched runtime was started. */
  starts(): KevStart[]
  /** Fresh profile with Kev 4B's model files on disk and no runtime: an install after updating. */
  reset(): Promise<void>
  close(): Promise<void>
}

function sparseFile(filePath: string, size: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const descriptor = fs.openSync(filePath, 'w')
  fs.ftruncateSync(descriptor, size)
  fs.closeSync(descriptor)
}

async function installKevModelFiles(models: string): Promise<void> {
  const kev = (await desktopCatalog()).find((model) => model.id === KEV_4B_ID)!
  const shards = kev.files
    .map((file) => path.basename(file.name))
    .filter((name) => /^model\.safetensors-\d+-of-\d+\.safetensors$/.test(name))
  for (const file of kev.files) {
    const target = path.join(models, file.name)
    if (path.basename(file.name) !== 'model.safetensors.index.json') {
      sparseFile(target, file.sizeBytes ?? 0)
      continue
    }
    const index = JSON.stringify({
      weight_map: Object.fromEntries(shards.map((shard, i) => [`layer.${i}.weight`, shard]))
    })
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, index.padEnd(file.sizeBytes ?? index.length, ' '))
  }
}

/** A runtime whose Python behaves like Kev's. */
function runtimeArchive(root: string): Buffer {
  const source = path.join(root, 'archive-source')
  const python = path.join(source, 'kev-runtime', 'python', 'bin', 'python3')
  fs.mkdirSync(path.dirname(python), { recursive: true })
  fs.writeFileSync(python, KEV_PYTHON, { mode: 0o755 })
  const output = path.join(root, 'kev-runtime.tar.gz')
  execFileSync('tar', ['-czf', output, '-C', source, 'kev-runtime'])
  return fs.readFileSync(output)
}

const SETTINGS = [
  'OFFGRID_DATA_DIR',
  'OFFGRID_BIN_DIR',
  'OFFGRID_RESOURCE_DIR',
  'OFFGRID_KEV_RUNTIMES'
]

export async function startKevRuntimeStore(root: string): Promise<KevRuntimeStore> {
  const before = SETTINGS.map((name) => [name, process.env[name]] as const)
  const data = path.join(root, 'data')
  const home = path.join(data, 'ogai-e', 'kev-runtime')
  const archive = runtimeArchive(root)
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const folder = `test-v1-${sha256.slice(0, 12)}`
  const requests: { range?: string }[] = []
  let served = archive
  let refusal: number | undefined
  const server = http.createServer((request, response) => {
    const { range } = request.headers
    requests.push({ range })
    if (refusal) return void response.writeHead(refusal).end()
    const start = Number(/bytes=(\d+)-/.exec(range ?? '')?.[1] ?? 0)
    response.writeHead(range ? 206 : 200).end(served.subarray(start))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/test-v1.tar.gz`
  const runtimes = path.join(root, 'runtimes.json')
  const offer = { url, sha256, bytes: archive.length, version: 'test-v1' }
  fs.writeFileSync(runtimes, JSON.stringify({ [`${process.platform}-${process.arch}`]: offer }))
  const bin = path.join(root, 'bin')
  installFakeLlamaEngine(bin)
  Object.assign(process.env, {
    OFFGRID_DATA_DIR: data,
    OFFGRID_BIN_DIR: bin,
    OFFGRID_KEV_RUNTIMES: runtimes
  })

  return {
    data,
    archive,
    home,
    folder,
    requests,
    serve: (bytes) => {
      served = bytes
    },
    respondWith: (status) => {
      refusal = status
    },
    starts: () => kevRuntimeAt(path.join(home, folder)).starts(),
    reset: async () => {
      await stopOgai()
      fs.rmSync(data, { recursive: true, force: true })
      requests.length = 0
      served = archive
      refusal = undefined
      await installKevModelFiles(path.join(data, 'models'))
    },
    close: async () => {
      await stopOgai()
      for (const [name, value] of before)
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      await new Promise<void>((resolve) => server.close(() => resolve()))
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
}
