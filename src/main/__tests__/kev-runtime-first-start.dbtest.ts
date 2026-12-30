import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { KEV_4B_ID, listInstalled } from '../models-manager'
import { decisionRuntime } from '../accessibility/decision-runtime'
import { kevStillToFetch } from '../ogai'
import { startKevRuntimeStore, type KevRuntimeStore } from './kev-runtime-store-fixture'

// A Kev install from a release that bundled the runtime: after the update the model is on
// disk and the runtime is gone. Kev's first start fetches it, then runs that Python.
let store: KevRuntimeStore

beforeAll(async () => {
  store = await startKevRuntimeStore(
    fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-kev-first-start-'))
  )
})
beforeEach(() => store.reset())
afterEach(() => decisionRuntime.shutdown())
afterAll(() => store.close())

// The fixture runtime's python3 is a POSIX script, so it starts on macOS and Linux.
describe.skipIf(process.platform === 'win32')('Kev first start without its runtime', () => {
  it('downloads the runtime, then starts Kev from it', async () => {
    expect(await listInstalled()).toContain(KEV_4B_ID)
    expect(kevStillToFetch()).toBeGreaterThan(0)

    await decisionRuntime.start(KEV_4B_ID)

    expect(decisionRuntime.running).toBe(true)
    expect(store.starts()).toHaveLength(1)
    expect(store.requests).toHaveLength(1)
  })

  it('says the runtime download failed instead of starting Kev', async () => {
    store.serve(Buffer.alloc(store.archive.length))

    await expect(decisionRuntime.start(KEV_4B_ID)).rejects.toThrow(
      /Kev's runtime could not be downloaded: .*Checksum mismatch/
    )
    expect(decisionRuntime.running).toBe(false)
    expect(store.starts()).toHaveLength(0)
  })
})
