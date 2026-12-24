/**
 * Where a reply ran, against the plan (OGAI-E): a CUDA build that will not start never hides itself.
 *
 * The backend scan, the CUDA probe, the planned ladder, the launch ladder, the placement parser and
 * the reply's Generation details are production code. One fake stands at the native boundary, a
 * llama-server installed twice (e2e/fixtures/planned-cuda-llama-server.mjs): a CUDA build that
 * fails to start, and a Vulkan build that answers.
 *
 * Proves, from what the user sees: on an NVIDIA box whose CUDA build fails, the reply runs on
 * Vulkan and its details read "Vulkan, planned CUDA", never a bare "Vulkan".
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { completeOnboarding } from './helpers/onboarding'
import { launchOffGrid, targetIsPackaged } from './helpers/launch'

const hasNvidiaDevice = (): boolean => {
  try {
    return fs.readdirSync('/dev').some((name) => /^nvidia\d+$/.test(name))
  } catch {
    return false
  }
}

let app: ElectronApplication | null = null
let page: Page
let rootDir: string

function installEngines(profileDir: string): string {
  const modelsDir = path.join(profileDir, 'models')
  const binDir = path.join(profileDir, 'bin')
  fs.mkdirSync(modelsDir, { recursive: true })
  const model = Buffer.alloc(2_048)
  model.write('GGUF')
  fs.writeFileSync(path.join(modelsDir, 'planned-cuda.gguf'), model)
  fs.writeFileSync(
    path.join(modelsDir, 'active-model.json'),
    JSON.stringify({ id: 'planned-cuda-model', primary: 'planned-cuda.gguf', mmproj: null })
  )
  const fixture = path.join(process.cwd(), 'e2e', 'fixtures', 'planned-cuda-llama-server.mjs')
  for (const folder of ['llama-cuda', 'llama']) {
    fs.mkdirSync(path.join(binDir, folder), { recursive: true })
    const executable = path.join(binDir, folder, 'llama-server')
    fs.copyFileSync(fixture, executable)
    fs.chmodSync(executable, 0o755)
  }
  return binDir
}

test.describe('Where a reply ran, against the plan', () => {
  test.skip(targetIsPackaged(), 'This native-boundary fixture is for the source-built E2E target.')
  test.skip(
    process.platform !== 'linux' || !hasNvidiaDevice(),
    'A failed CUDA build is only planned on a Linux box with the NVIDIA driver.'
  )
  test.describe.configure({ timeout: 240_000 })

  test.beforeEach(async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-planned-cuda-'))
    const profileDir = path.join(rootDir, 'profile')
    const binDir = installEngines(profileDir)
    app = await launchOffGrid({
      env: {
        ...process.env,
        OFFGRID_USER_DATA: profileDir,
        OFFGRID_BIN_DIR: binDir,
        OFFGRID_EMBEDDINGS_OFFLINE: '1',
        NODE_ENV: 'production',
        NO_PROXY: '127.0.0.1,localhost'
      }
    })
    page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await completeOnboarding(page)
    await page.evaluate(() => window.api.saveSetting('showGenerationDetails', true))
    await page.getByRole('button', { name: 'Chat', exact: true }).click()
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible()
    const captureDismiss = page.getByRole('button', { name: 'Dismiss', exact: true })
    if (await captureDismiss.isVisible().catch(() => false)) await captureDismiss.click()
  })

  test.afterEach(async () => {
    const running = app
    app = null
    if (running) await running.close()
    if (path.basename(rootDir).startsWith('offgrid-planned-cuda-')) {
      fs.rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('a CUDA build that will not start: the reply runs on Vulkan and says it was planned for CUDA', async () => {
    const composer = page.getByRole('textbox', { name: 'Message', exact: true })
    await composer.fill('Plan check: hello')
    await composer.press('Enter')
    await expect(page.getByText('Answered on Vulkan.', { exact: true }).last()).toBeVisible({
      timeout: 90_000
    })
    const details = page.getByText(/Vulkan, planned CUDA/).last()
    if (!(await details.isVisible().catch(() => false))) {
      await page.getByText('Generation details').last().click()
    }
    await expect(details).toBeVisible()
  })
})
