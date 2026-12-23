import { _electron as electron, expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchOffGrid, targetIsPackaged } from './helpers/launch'
import { completeOnboarding } from './helpers/onboarding'
import { gotoSettings, openSettingsSection } from './helpers/settings'

// Settings › Features on a temporary demo profile: switch a feature off, see it leave, switch it back.
const SHOTS = process.env.OFFGRID_E2E_SHOTS ?? path.resolve('e2e/screenshots')

let app: Awaited<ReturnType<typeof electron.launch>> | null = null
let page: Page
let profileDir: string | undefined

const shot = (name: string): Promise<Buffer> =>
  page.screenshot({
    path: path.join(SHOTS, `feature-switches-${name}.png`),
    animations: 'disabled'
  })

const nav = (): ReturnType<Page['getByRole']> =>
  page.getByRole('navigation', { name: 'Primary navigation' })

const openFeatures = async (): Promise<ReturnType<Page['getByRole']>> => {
  await gotoSettings(page)
  await openSettingsSection(page, 'Features')
  const features = page.getByRole('switch', { name: 'Notes', exact: true })
  await features.scrollIntoViewIfNeeded()
  return features
}

test.describe('Settings › Features', () => {
  test.skip(!fs.existsSync(path.resolve('pro/package.json')), 'Pro is required for Features.')
  test.skip(targetIsPackaged(), 'This source test uses OFFGRID_PRO=1 to activate Pro.')
  test.setTimeout(180_000)

  test.beforeEach(async () => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-feature-switches-'))
    fs.mkdirSync(SHOTS, { recursive: true })
    app = await launchOffGrid({
      env: {
        ...process.env,
        OFFGRID_USER_DATA: profileDir,
        OFFGRID_PRO: '1',
        OFFGRID_SEED: '',
        OFFGRID_SEED_PRO: '',
        NODE_ENV: 'production'
      }
    })
    page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1280, 900)
    })
    await completeOnboarding(page)
    const expand = page.getByRole('button', { name: 'Expand sidebar', exact: true })
    if (await expand.isVisible()) await expand.click()
  })

  test.afterEach(async () => {
    const running = app
    app = null
    try {
      if (running) {
        const child = running.process()
        await running.close()
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => child.once('exit', () => resolve()))
        }
      }
    } finally {
      if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true })
      profileDir = undefined
    }
  })

  test('a feature switched off leaves the sidebar, and comes back when switched on', async () => {
    await expect(nav().getByRole('button', { name: 'Notes', exact: true })).toBeVisible()
    const notes = await openFeatures()
    await expect(notes).toBeChecked()
    await shot('settings')

    await notes.click()
    await expect(notes).not.toBeChecked()
    await expect(nav().getByRole('button', { name: 'Notes', exact: true })).toHaveCount(0)
    await shot('notes-off')

    // Vault off: its screen shows only the switch, nothing of the vault.
    const vault = page.getByRole('switch', { name: 'Vault', exact: true })
    await vault.click()
    await expect(vault).not.toBeChecked()
    await shot('vault-off')

    // Back on: everything returns, nothing lost.
    await notes.click()
    await vault.click()
    await expect(notes).toBeChecked()
    await expect(vault).toBeChecked()
    await expect(nav().getByRole('button', { name: 'Notes', exact: true })).toBeVisible()
    await shot('back-on')
  })
})
