import { expect, test, type ElectronApplication } from '@playwright/test'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import electronExecutable from 'electron'
import { launchOffGrid } from './helpers/launch'

/**
 * Opening the app while it is already open. The second copy hands over what it was started with and
 * ends: it shows no window, and never opens the database the first copy is using.
 */
let app: ElectronApplication | undefined
let profile: string
let environment: Record<string, string | undefined>

test.beforeAll(async () => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-second-start-'))
  environment = {
    ...process.env,
    OFFGRID_USER_DATA: profile,
    OFFGRID_PRO: '0',
    OFFGRID_E2E_HEADLESS: '1',
    NODE_ENV: 'production'
  }
  // The real rule is under test, so neither copy may run as an isolated one.
  delete environment.OFFGRID_E2E_ISOLATED_INSTANCE
  delete environment.ELECTRON_RUN_AS_NODE
  app = await launchOffGrid({ env: environment })
  await (await app.firstWindow()).waitForLoadState('domcontentloaded')
  await app.evaluate(({ app: first }) => {
    const told: string[][] = []
    Object.assign(globalThis, { told })
    first.on('second-instance', (_event, argv) => told.push(argv))
  })
})

test.afterAll(async () => {
  await app?.close().catch(() => undefined)
  fs.rmSync(profile, { recursive: true, force: true })
})

async function openAgain(...args: string[]): Promise<{ code: number | null; said: string }> {
  // As Playwright starts the first copy: an unpacked Electron on Linux has no set-up sandbox helper.
  const flags = process.platform === 'linux' ? ['--no-sandbox'] : []
  const child = spawn(
    electronExecutable as unknown as string,
    [...flags, path.resolve('.'), ...args],
    { env: environment, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let said = ''
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      said += chunk
    })
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  return { code, said }
}

for (const [what, args] of [
  ['a second click', []],
  ['a link', ['offgrid://open']],
  ['a desktop shortcut', ['--action=clipboard-popup']],
  ['a server-only start', ['--server-only']]
] as const) {
  test(`${what} reaches the open app and starts nothing of its own`, async () => {
    const second = await openAgain(...args)

    expect(second.code).toBe(0)
    expect(second.said).not.toContain('Opening database')
    expect(second.said).not.toContain('gateway at')
    const first = await app!.evaluate(({ BrowserWindow }) => ({
      told: (globalThis as unknown as { told: string[][] }).told.at(-1),
      windows: BrowserWindow.getAllWindows().length
    }))
    expect(first.told).toEqual(expect.arrayContaining([...args]))
    expect(first.windows).toBe(1)
  })
}
