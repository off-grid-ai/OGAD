import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  KEV_4B_ID,
  downloadModel,
  listInstalled,
  type DownloadProgress
} from '../../models-manager'
import { kevStillToFetch } from '../../ogai'
import {
  startKevRuntimeStore,
  type KevRuntimeStore
} from '../../__tests__/kev-runtime-store-fixture'

// On a Mac the first Kev model also brings the Python it runs on, from the runtime store.
let store: KevRuntimeStore

beforeAll(async () => {
  store = await startKevRuntimeStore(
    fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-kev-runtime-download-'))
  )
})
beforeEach(() => store.reset())
afterAll(() => store.close())

// The fixture's Python is a POSIX script.
describe.skipIf(process.platform === 'win32')('Kev runtime download with the Kev model', () => {
  it('installs the runtime in the same download job, with one bar for both', async () => {
    expect(kevStillToFetch()).toBe(store.archive.length)
    const progress: DownloadProgress[] = []

    expect(await downloadModel(KEV_4B_ID, (event) => progress.push({ ...event }))).toEqual({
      success: true
    })

    expect(fs.readdirSync(store.home)).toEqual([store.folder])
    expect(kevStillToFetch()).toBe(0)
    const transfer = progress.filter((event) => event.currentFile === 'Kev runtime')
    expect(transfer.at(-1)).toMatchObject({
      fileIndex: 1,
      fileCount: 1,
      downloadedBytes: store.archive.length,
      totalBytes: store.archive.length
    })
    expect(progress.at(-1)).toMatchObject({ status: 'completed', percent: 100 })
    expect(await listInstalled()).toContain(KEV_4B_ID)
  })

  it('keeps the runtime an earlier version of the app fetched', async () => {
    expect((await downloadModel(KEV_4B_ID)).success).toBe(true)
    // Where it was before the app used OGAI-E.
    const earlier = path.join(store.data, 'kev-runtime')
    fs.renameSync(store.home, earlier)
    store.requests.length = 0

    expect(kevStillToFetch()).toBe(0)
    expect((await downloadModel(KEV_4B_ID)).success).toBe(true)

    expect(store.requests).toEqual([])
    expect(fs.readdirSync(store.home)).toEqual([store.folder])
    expect(fs.existsSync(earlier)).toBe(false)
  })

  it('goes on with a runtime an earlier version of the app was still fetching', async () => {
    const partial = path.join(store.data, 'kev-runtime', `${store.folder}.tar.gz.part`)
    fs.mkdirSync(path.dirname(partial), { recursive: true })
    fs.writeFileSync(partial, store.archive.subarray(0, 100))

    expect((await downloadModel(KEV_4B_ID)).success).toBe(true)

    expect(store.requests).toEqual([{ range: 'bytes=100-' }])
    expect(fs.readdirSync(store.home)).toEqual([store.folder])
  })

  it('fails the download and installs nothing when the archive is not the pinned one', async () => {
    const corrupt = Buffer.from(store.archive)
    corrupt.writeUInt8(corrupt.readUInt8(corrupt.length - 1) ^ 0xff, corrupt.length - 1)
    store.serve(corrupt)
    const progress: DownloadProgress[] = []

    const result = await downloadModel(KEV_4B_ID, (event) => progress.push({ ...event }))

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/Checksum mismatch/)
    expect(progress.at(-1)?.status).toBe('failed')
    expect(kevStillToFetch()).toBe(store.archive.length)
  })

  it('fails the download when the runtime store is unavailable', async () => {
    store.respondWith(503)
    const result = await downloadModel(KEV_4B_ID)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/503/)
    expect(kevStillToFetch()).toBe(store.archive.length)
  })
})
