import { afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Every test file gets a data folder of its own, unless it names one. runtime-env finds no Electron in a test, also not
 * a test's stand-in, and then falls back to <cwd>/.offgrid: one folder for all of them. A file that left an encrypted
 * database there made the next one fail on a key it could not unlock, in some orders only.
 *
 * Listed first in the set-up of both suites, so it clears up after everything else has stopped.
 */
const before = process.env.OFFGRID_DATA_DIR
const own = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-test-data-'))
if (!before) process.env.OFFGRID_DATA_DIR = own

afterAll(() => {
  if (before === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = before
  try {
    fs.rmSync(own, { recursive: true, force: true })
  } catch {
    // Windows keeps a database that is still open. It lies in the system's temporary folder.
  }
})
