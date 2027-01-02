/**
 * E2E: a narrow window stays usable at every zoom step. The message box leaves room for the
 * messages and keeps its buttons apart, and a side panel never starts left of the window. A page
 * with a list beside a detail shows one of them, and no words run off the right side.
 * Real built app, free, fresh temp profile.
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { launchOffGrid } from './helpers/launch'
import { completeOnboarding } from './helpers/onboarding'
import { createVaultThroughGate } from './helpers/vault'
import { gotoScreen, mainWindow } from './helpers/windows'
import { ZOOM_STEP } from '../src/shared/window-zoom'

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

/** Words or controls a person can't reach: they stick out of the window or of a box that hides them. */
const cutOff = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const hides = (element: Element): boolean => getComputedStyle(element).overflowX !== 'visible'
    return [...document.querySelectorAll('[data-slot="page-content"] *')].flatMap((element) => {
      const words = [...element.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent?.trim())
        .join(' ')
        .trim()
      if (!words && !element.matches('input, button')) return []
      const range = document.createRange()
      range.selectNodeContents(element)
      const right = (words ? range : element).getBoundingClientRect().right
      if (!element.getBoundingClientRect().width) return []
      // An ellipsis is a deliberate cut. A flex box never draws one: it just cuts.
      for (let box: Element | null = element; box; box = box.parentElement) {
        if (!hides(box) || box.getBoundingClientRect().right + 1 >= right) continue
        const style = getComputedStyle(box)
        return style.textOverflow === 'ellipsis' && !style.display.includes('flex')
          ? []
          : [`${words || element.getAttribute('placeholder') || element.tagName}`]
      }
      return right > innerWidth + 1 ? [words] : []
    })
  })

test('a list and its detail take turns in a narrow window, and come back in a wide one', async () => {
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
    // The app keeps the size a person set and puts it back over any other, so this sets that one.
    const resize = async (width: number, level: number): Promise<void> => {
      await app.evaluate(({ BrowserWindow }, next) => {
        BrowserWindow.getAllWindows()[0]!.setSize(next, 944)
      }, width)
      await page.evaluate(async (steps) => {
        await window.api.zoom.step(0)
        for (let step = 0; step < steps; step += 1) await window.api.zoom.step(1)
      }, level / ZOOM_STEP)
      await expect
        .poll(
          async () => Math.abs((await page.evaluate(() => innerWidth)) - width / 1.2 ** level),
          { message: `${width} px at zoom ${level}` }
        )
        .toBeLessThan(1)
    }
    const open = (name: string): Promise<void> =>
      page
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('button', { name, exact: true })
        .click()
    const showList = page.getByRole('button', { name: 'Show conversations', exact: true })
    const hideList = page.getByRole('button', { name: 'Collapse conversation list', exact: true })

    await test.step('the licence line on a Pro page is whole at every zoom step', async () => {
      for (const level of ZOOM_LEVELS) {
        await resize(1512, level)
        await open('Sync')
        await expect(page.getByText('Enter your license key')).toBeVisible()
        await page.screenshot({ path: test.info().outputPath(`pro-${level}.png`) })
        await expect.poll(() => cutOff(page), { message: `cut at zoom level ${level}` }).toEqual([])
      }
    })

    await test.step('the chat list closes by itself and comes back', async () => {
      await resize(1512, 0)
      await open('Chat')
      await expect(hideList).toBeVisible()
      for (const level of ZOOM_LEVELS) {
        await resize(600, level)
        await expect(showList).toBeVisible()
        await expect(page.getByText('No conversations yet')).not.toBeInViewport()
        await page.screenshot({ path: test.info().outputPath(`chat-list-${level}.png`) })
      }
      // The button still opens it here, and a wide window has it back as it was.
      await showList.click()
      await expect(hideList).toBeVisible()
      await hideList.click()
      await expect(showList).toBeVisible()
      await resize(1512, 0)
      await expect(hideList).toBeVisible()
      await expect(page.getByText('No conversations yet')).toBeInViewport()
    })

    await test.step('Projects shows the list or the project', async () => {
      await resize(600, 2.5)
      await open('Projects')
      const find = page.getByRole('textbox', { name: 'Find a project' })
      await expect(find).toBeVisible()
      await page.screenshot({ path: test.info().outputPath('projects-empty.png') })
      await expect.poll(() => cutOff(page)).toEqual([])
      await page.getByRole('button', { name: 'New project' }).first().click()
      await page.getByPlaceholder('Project name…').fill('Garden plan')
      await page.keyboard.press('Enter')
      await expect(page.getByRole('heading', { name: 'Garden plan' })).toBeVisible()
      await expect(find).toBeHidden()
      await page.screenshot({ path: test.info().outputPath('projects-open.png') })
      await expect.poll(() => cutOff(page)).toEqual([])
      await page.getByRole('button', { name: 'Back to projects' }).click()
      await expect(find).toBeVisible()
      await page.getByRole('button', { name: 'Garden plan', exact: true }).click()
      await expect(find).toBeHidden()
      await resize(1512, 0)
      await expect(find).toBeVisible()
      await expect(page.getByRole('button', { name: 'Back to projects' })).toBeHidden()
    })
  } finally {
    await app.close().catch(() => undefined)
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})

test('the last button of Notes and Vault stays in a narrow window at every zoom step', async () => {
  test.skip(!fs.existsSync(path.resolve('pro/package.json')), 'Notes and Vault are Pro screens')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-narrow-'))
  const app = await launchOffGrid({
    env: {
      ...process.env,
      OFFGRID_USER_DATA: userDataDir,
      OFFGRID_PRO: '1',
      OFFGRID_E2E_HEADLESS: '1',
      NODE_ENV: 'production'
    }
  })
  try {
    const page = await mainWindow(app)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await completeOnboarding(page)
    await gotoScreen(page, 'Vault')
    await createVaultThroughGate(page, 'Narrow-demo-2026!')
    await gotoScreen(page, 'Notes')
    await page.getByRole('button', { name: 'New note' }).first().click()
    const narrow = await app.browserWindow(page)
    await narrow.evaluate((window) => window.setSize(600, 944))
    for (const level of ZOOM_LEVELS) {
      await page.evaluate(async (steps) => {
        await window.api.zoom.step(0)
        for (let step = 0; step < steps; step += 1) await window.api.zoom.step(1)
      }, level / ZOOM_STEP)
      await expect
        .poll(async () => Math.abs((await page.evaluate(() => innerWidth)) - 600 / 1.2 ** level))
        .toBeLessThan(1)
      for (const [screen, buttons] of [
        ['Notes', ['History', 'Export a copy', 'Notes settings']],
        ['Vault', ['Shared links', 'Lock vault']]
      ] as const) {
        await gotoScreen(page, screen)
        for (const name of buttons)
          await expect(
            page.getByRole('button', { name, exact: true }),
            `${name} at zoom level ${level}`
          ).toBeInViewport({ ratio: 1 })
        await page.screenshot({ path: test.info().outputPath(`${screen}-${level}.png`) })
      }
    }
  } finally {
    await app.close().catch(() => undefined)
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
