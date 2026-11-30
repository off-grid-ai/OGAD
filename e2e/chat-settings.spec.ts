/**
 * E2E: Settings > Chat settings.
 *
 * Thinking effort is the composer's Thinking switch plus the Model settings thinking budget, said in
 * words; picking a level must write those two settings and the Model settings dropdown must agree.
 * "Suggest a next message" is on by default and its switch is stored.
 *
 * Fresh temp profile, OFFGRID_PRO=0, synthetic data only.
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { launchOffGrid } from './helpers/launch'
import { completeOnboarding } from './helpers/onboarding'
import { gotoSettings, openSettingsSection } from './helpers/settings'

let app: ElectronApplication | null = null
let page: Page
let userDataDir: string

test.beforeEach(async () => {
  test.setTimeout(180_000)
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-chat-settings-'))
  app = await launchOffGrid({
    env: {
      ...process.env,
      OFFGRID_USER_DATA: userDataDir,
      OFFGRID_PRO: '0',
      NODE_ENV: 'production'
    }
  })
  page = await app.firstWindow()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.waitForLoadState('domcontentloaded')
  await completeOnboarding(page)
})

test.afterEach(async () => {
  const running = app
  app = null
  if (running) {
    const child = running.process()
    await running.close()
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    }
  }
  fs.rmSync(userDataDir, { recursive: true, force: true })
})

const stored = (): Promise<{ thinking: unknown; budget: unknown; suggestions: unknown }> =>
  page.evaluate(async () => {
    const settings = await window.api.getSettings()
    const llm = (await window.api.getLlmSettings()) as { reasoningBudget?: number }
    return {
      thinking: settings.composerThinking,
      budget: llm.reasoningBudget,
      suggestions: settings.chatSuggestions
    }
  })

test('thinking effort writes the thinking switch and budget; suggestions switch is stored', async () => {
  await gotoSettings(page)
  await openSettingsSection(page, 'Chat settings')

  const suggestions = page.locator('#chat-suggestions')
  await expect(suggestions).toHaveAttribute('aria-checked', 'true')

  const effort = page.getByRole('radiogroup', { name: 'Thinking effort' })
  await effort.getByRole('radio', { name: 'Standard' }).click()
  await expect.poll(stored).toMatchObject({ thinking: true, budget: 4096 })

  await effort.getByRole('radio', { name: 'Off' }).click()
  // Off turns thinking off and keeps the budget for when thinking comes back.
  await expect.poll(stored).toMatchObject({ thinking: false, budget: 4096 })

  await suggestions.click()
  await expect.poll(stored).toMatchObject({ suggestions: false })
  await expect(suggestions).toHaveAttribute('aria-checked', 'false')

  // The Model settings thinking budget shows the same value.
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('og:open-model-settings-panel', { detail: { tab: 'model' } })
    )
  )
  await expect(page.locator('#thinking-budget')).toContainText('4K tokens')
})
