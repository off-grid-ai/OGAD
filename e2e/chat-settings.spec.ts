/**
 * E2E: Chat's own settings (the gear in Chat): Thinking effort and Suggest a next message.
 *
 * Thinking effort is the active model's thinking switch plus its thinking budget, said in words;
 * picking a level must write those two values, and the Thinking budget row and the composer's
 * Thinking button must agree. "Suggest a next message" is on by default and its switch is stored.
 *
 * Fresh temp profile, OFFGRID_PRO=0, synthetic data only.
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { launchOffGrid } from './helpers/launch'
import { completeOnboarding } from './helpers/onboarding'
import { navButton } from './helpers/settings'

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
    const llm = (await window.api.getLlmSettings()) as {
      reasoningBudget?: number
      thinking?: boolean
    }
    return {
      thinking: llm.thinking,
      budget: llm.reasoningBudget,
      suggestions: settings.chatSuggestions
    }
  })

test('thinking effort writes the thinking switch and budget; suggestions switch is stored', async () => {
  const expandSidebar = page.getByRole('button', { name: 'Expand sidebar' })
  if (await expandSidebar.isVisible().catch(() => false)) await expandSidebar.click()
  await navButton(page, 'Chat').click()
  // Chat's own settings: the gear in the chat header opens them on the Text tab.
  await page.getByTestId('main-workspace').getByRole('button', { name: 'Settings' }).click()

  const suggestions = page.locator('#chat-suggestions')
  await expect(suggestions).toHaveAttribute('aria-checked', 'true')

  const effort = page.getByRole('radiogroup', { name: 'Thinking effort' })
  await effort.getByRole('radio', { name: 'Standard' }).click()
  await expect(page.locator('#thinking-budget')).toContainText('4K tokens')
  await page.screenshot({ path: test.info().outputPath('chat-settings-panel.png') })
  await expect.poll(stored).toMatchObject({ thinking: true, budget: 4096 })

  await effort.getByRole('radio', { name: 'Off' }).click()
  // Off turns thinking off and keeps the budget for when thinking comes back.
  await expect.poll(stored).toMatchObject({ thinking: false, budget: 4096 })

  await suggestions.click()
  await expect.poll(stored).toMatchObject({ suggestions: false })
  await expect(suggestions).toHaveAttribute('aria-checked', 'false')

  // The thinking budget row beside it shows the same value.
  await expect(page.locator('#thinking-budget')).toContainText('4K tokens')

  // The composer's Thinking button follows: Standard turns it on.
  await effort.getByRole('radio', { name: 'Standard' }).click()
  await expect.poll(stored).toMatchObject({ thinking: true })
  await page.getByRole('button', { name: 'Close' }).first().click()
  await expect(page.getByRole('button', { name: /^Thinking/ })).toHaveClass(/border-green-500/)
})
