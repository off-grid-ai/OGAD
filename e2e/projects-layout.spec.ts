/**
 * RELEASE_TEST_CHECKLIST #59 - a populated Projects workspace uses the desktop
 * canvas as a dense master-detail surface, with project chats laid out in a
 * multi-column collection. Synthetic records enter through the production IPC
 * handlers and are rendered by the production Electron UI.
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchOffGrid } from './helpers/launch'
import { completeOnboarding } from './helpers/onboarding'
import fs from 'fs'
import os from 'os'
import path from 'path'

let app: ElectronApplication
let page: Page
let userDataDir: string

test.beforeAll(async () => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-projects-layout-'))
  app = await launchOffGrid({
    env: {
      ...process.env,
      OFFGRID_USER_DATA: userDataDir,
      OFFGRID_PRO: '0',
      NODE_ENV: 'production'
    }
  })
  page = await app.firstWindow()
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.waitForLoadState('domcontentloaded')
  await completeOnboarding(page)
  await expect(page.getByRole('heading', { name: 'Models' })).toBeVisible()

  await page.evaluate(async () => {
    const projectIds: string[] = []
    for (let index = 1; index <= 12; index += 1) {
      const ordinal = String(index).padStart(2, '0')
      const id = await window.api.createProject({
        name: `Synthetic Project ${ordinal}`,
        description: `Synthetic desktop-layout fixture ${ordinal}`
      })
      projectIds.push(id)
    }

    const detailProjectId = projectIds.at(-1)
    if (!detailProjectId) throw new Error('Synthetic project setup failed')
    for (let index = 1; index <= 8; index += 1) {
      const ordinal = String(index).padStart(2, '0')
      await window.api.createRagConversation(
        `synthetic-project-chat-${ordinal}`,
        `Synthetic chat ${ordinal}`,
        detailProjectId
      )
    }
  })

  // c6a055a9f made the rail expand on hover. Pin it before measuring layout.
  const navigation = page.getByRole('navigation', { name: 'Primary navigation' })
  await navigation.hover()
  await navigation.getByRole('button', { name: 'Pin sidebar', exact: true }).click()
  await navigation.getByRole('button', { name: 'Projects', exact: true }).click()
  // The heading is the open project's name; finding a project is on the screen either way.
  await expect(page.getByRole('textbox', { name: 'Find a project', exact: true })).toBeVisible()
})

test.afterAll(async () => {
  await app?.close()
  fs.rmSync(userDataDir, { recursive: true, force: true })
})

test('populated projects stay dense, adjacent, and reachable on a wide desktop (#59)', async () => {
  const lastProject = page.getByRole('button', { name: 'Synthetic Project 12', exact: true })
  // ProjectsScreen has no list/detail landmarks. Use the closest containers from its named
  // controls; generic roles omit plain divs from the accessible tree.
  const master = page.getByRole('textbox', { name: 'Find a project', exact: true }).locator('../..')
  const projectList = lastProject.locator('..')
  const detail = master.locator('xpath=following-sibling::div[1]')
  const header = page
    .getByRole('banner')
    .filter({ has: page.getByRole('radiogroup', { name: 'Project view' }) })

  await expect(master.getByRole('button', { name: /^Synthetic Project \d{2}$/ })).toHaveCount(12)
  await lastProject.click()
  await expect(
    header.getByRole('heading', { name: 'Synthetic Project 12', exact: true })
  ).toBeVisible()
  await expect(detail.getByText('8 chats', { exact: true })).toBeVisible()

  const geometry = await Promise.all([
    master.boundingBox(),
    detail.boundingBox(),
    projectList.boundingBox(),
    lastProject.boundingBox()
  ])
  const [masterBox, detailBox, listBox, selectedBox] = geometry
  expect(masterBox).not.toBeNull()
  expect(detailBox).not.toBeNull()
  expect(listBox).not.toBeNull()
  expect(selectedBox).not.toBeNull()
  if (!masterBox || !detailBox || !listBox || !selectedBox) return

  const masterShare = masterBox.width / (masterBox.width + detailBox.width)
  expect(masterBox.width).toBeGreaterThanOrEqual(180)
  expect(masterBox.width).toBeLessThanOrEqual(280)
  expect(masterShare).toBeGreaterThan(0.1)
  expect(masterShare).toBeLessThan(0.22)
  expect(Math.abs(detailBox.x - (masterBox.x + masterBox.width))).toBeLessThanOrEqual(2)
  expect(detailBox.width).toBeGreaterThan(masterBox.width * 3)
  expect(Math.abs(detailBox.height - masterBox.height)).toBeLessThanOrEqual(2)
  expect(selectedBox.x).toBeGreaterThanOrEqual(listBox.x)
  expect(selectedBox.x + selectedBox.width).toBeLessThanOrEqual(listBox.x + listBox.width)
  expect(selectedBox.y).toBeGreaterThanOrEqual(listBox.y)
  expect(selectedBox.y + selectedBox.height).toBeLessThanOrEqual(listBox.y + listBox.height)

  const viewControls = ['Chats', 'Artifacts', 'Knowledge & settings'].map((name) =>
    header.getByRole('radio', { name, exact: true })
  )
  const headerBox = await header.boundingBox()
  expect(headerBox).not.toBeNull()
  if (!headerBox) return
  for (const control of viewControls) {
    await expect(control).toBeVisible()
    const box = await control.boundingBox()
    expect(box).not.toBeNull()
    if (!box) continue
    expect(box.x).toBeGreaterThanOrEqual(headerBox.x)
    expect(box.x + box.width).toBeLessThanOrEqual(headerBox.x + headerBox.width)
    expect(box.y).toBeGreaterThanOrEqual(headerBox.y)
    expect(box.y + box.height).toBeLessThanOrEqual(detailBox.y)
  }

  const chatGrid = detail.getByRole('button', { name: /^Synthetic chat 01\b/ }).locator('..')
  await expect(chatGrid.getByRole('button', { name: /^Synthetic chat \d{2}/ })).toHaveCount(8)
  const columns = await chatGrid.evaluate(
    (element) => getComputedStyle(element).gridTemplateColumns.split(' ').length
  )
  expect(columns).toBeGreaterThanOrEqual(3)

  const gridBox = await chatGrid.boundingBox()
  const firstCardBox = await chatGrid
    .getByRole('button', { name: /^Synthetic chat 01\b/ })
    .boundingBox()
  expect(gridBox).not.toBeNull()
  expect(firstCardBox).not.toBeNull()
  if (!gridBox || !firstCardBox) return
  expect(firstCardBox.width).toBeLessThan(gridBox.width / 2)
  expect(firstCardBox.x).toBeGreaterThanOrEqual(detailBox.x)
  expect(firstCardBox.x + firstCardBox.width).toBeLessThanOrEqual(detailBox.x + detailBox.width)
})
