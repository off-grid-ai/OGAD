/**
 * E2E: a narrow window stays usable at every zoom step. The message box leaves room for the
 * messages and keeps its buttons apart, and a side panel never starts left of the window.
 * Real built app, free, fresh temp profile.
 */
import { test, expect, type Locator } from '@playwright/test'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { launchOffGrid } from './helpers/launch'
import { completeOnboarding } from './helpers/onboarding'

test.describe.configure({ timeout: 180_000 })

/** 100, 120, 144 and about 158%: the steps of the app's own zoom. */
const ZOOM_LEVELS = [0, 1, 2, 2.5]

const leftEdge = (panel: Locator): Promise<number> =>
  panel.evaluate((element) => Math.round(element.getBoundingClientRect().left))

test('a 600 px window keeps the message box small and the side panels whole', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-narrow-'))
  const app = await launchOffGrid({
    env: {
      ...process.env,
      OFFGRID_USER_DATA: userDataDir,
      OFFGRID_PRO: '0',
      OFFGRID_E2E_HEADLESS: '1',
      NODE_ENV: 'production'
    }
  })
  try {
    const page = await app.firstWindow()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.waitForLoadState('domcontentloaded')
    await completeOnboarding(page)
    await page.getByRole('button', { name: 'Chat', exact: true }).first().click()
    const composer = page.getByTestId('chat-composer')
    await composer.getByRole('textbox').first().fill('What fits in a narrow window?')

    for (const level of ZOOM_LEVELS) {
      await app.evaluate(({ BrowserWindow }, zoom) => {
        const main = BrowserWindow.getAllWindows()[0]!
        main.setSize(600, 944)
        main.webContents.setZoomLevel(zoom)
      }, level)
      await expect
        .poll(() => page.evaluate(() => Math.round(window.innerWidth * window.devicePixelRatio)))
        .toBeLessThanOrEqual(600)

      // Less than a third of the window, and mic and send never lie on another button.
      await expect
        .poll(
          () =>
            composer.evaluate((element) => element.getBoundingClientRect().height / innerHeight),
          { message: `message box at zoom level ${level}` }
        )
        .toBeLessThan(1 / 3)
      await page.screenshot({ path: test.info().outputPath(`chat-${level}.png`) })
      const covered = (): Promise<string[]> =>
        composer.evaluate((element) =>
          ['Record', 'Send'].filter((name) => {
            const button = [...element.querySelectorAll('button')].find((one) =>
              one.getAttribute('aria-label')?.startsWith(name)
            )
            if (!button) return true
            const box = button.getBoundingClientRect()
            const points = [box.left + 3, box.left + box.width / 2, box.right - 3]
            return points.some(
              (x) => !button.contains(document.elementFromPoint(x, box.top + box.height / 2))
            )
          })
        )
      await expect.poll(covered, { message: `covered buttons at zoom level ${level}` }).toEqual([])

      for (const [button, panel] of [
        ['Active models', 'Active models'],
        ['Settings', 'Model settings']
      ] as const) {
        await page.getByRole('button', { name: button, exact: true }).last().click()
        const opened = page.getByRole('dialog', { name: panel })
        await expect(opened).toBeVisible()
        await expect
          .poll(() => leftEdge(opened), { message: `${panel} at zoom level ${level}` })
          .toBeGreaterThanOrEqual(0)
        await page.screenshot({ path: test.info().outputPath(`${panel}-${level}.png`) })
        await page.keyboard.press('Escape')
        await expect(opened).toBeHidden()
      }
    }
  } finally {
    await app.close().catch(() => undefined)
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
