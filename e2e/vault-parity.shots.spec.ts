import { _electron as electron, expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { launchOffGrid, targetIsPackaged } from './helpers/launch'
import { completeOnboarding } from './helpers/onboarding'
import { gotoSettings, navButton, openSettingsSection } from './helpers/settings'
import { createVaultThroughGate } from './helpers/vault'
import { closeAndWait } from './helpers/windows'

// Vault parity, the Features page, connector API keys and cloud models, in the real app on a throwaway
// profile. Made-up items only. Each step checks what it did, then takes the review screen.
const SHOTS = process.env.OFFGRID_E2E_SHOTS ?? path.resolve('e2e/screenshots')
const PASSWORD = 'made up vault words'

let app: Awaited<ReturnType<typeof electron.launch>> | null = null
let page: Page
let profileDir: string
let server: http.Server
let base: string
const seen: { url: string; key: string }[] = []
/** Tool lists the stand-in answered with the key: the connector found its tools. */
let toolLists = 0

const shot = async (name: string): Promise<void> => {
  // Panels open with a motion/react transition, which `animations: 'disabled'` does not finish.
  await page.waitForTimeout(700)
  await page.screenshot({
    path: path.join(SHOTS, `vault-parity-${name}.png`),
    animations: 'disabled'
  })
}

async function open(): Promise<void> {
  app = await launchOffGrid({
    appEntry: 'e2e/fixtures/real-keyring.cjs',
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
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 900))
  await completeOnboarding(page)
  const expand = page.getByRole('button', { name: 'Expand sidebar', exact: true })
  if (await expand.isVisible()) await expand.click()
}

/** A model server that lists models, and an MCP server that wants its key. */
function standIn(): Promise<void> {
  server = http.createServer((req, res) => {
    const key = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '')
    seen.push({ url: req.url ?? '', key })
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const json = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.url?.endsWith('/models'))
        return json(200, { data: [{ id: 'made-up-chat' }, { id: 'made-up-video' }] })
      if (req.url !== '/mcp') return json(404, {})
      if (key !== 'made-up-key') return json(401, { error: 'key' })
      const call = JSON.parse(raw || '{}') as { id?: number; method?: string }
      if (call.id === undefined) return json(202, {})
      if (call.method === 'tools/list') toolLists++
      const result =
        call.method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'notes', version: '1' }
            }
          : {
              tools: [
                { name: 'find_note', description: 'Finds a note', inputSchema: { type: 'object' } }
              ]
            }
      json(200, { jsonrpc: '2.0', id: call.id, result })
    })
  })
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      resolve()
    })
  )
}

test.describe('vault parity', () => {
  test.skip(!fs.existsSync(path.resolve('pro/package.json')), 'Pro is required for the Vault.')
  test.skip(targetIsPackaged(), 'This source test uses OFFGRID_PRO=1 to activate Pro.')
  test.setTimeout(300_000)

  test.beforeEach(async () => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-vault-parity-'))
    fs.mkdirSync(SHOTS, { recursive: true })
    await standIn()
    await open()
  })
  test.afterEach(async () => {
    if (app) await closeAndWait(app).catch(() => undefined)
    app = null
    server.close()
    fs.rmSync(profileDir, { recursive: true, force: true })
  })

  test('one unlock outlasts a restart, and Lock ends it', async () => {
    await navButton(page, 'Vault').click()
    await createVaultThroughGate(page, PASSWORD)
    await page.getByRole('button', { name: 'New entry' }).first().click()
    await page.getByRole('radio', { name: 'Card', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Travel card')
    await page.getByLabel('Cardholder', { exact: true }).fill('Made Up Person')
    await page.getByLabel('Expiry', { exact: true }).fill('12/30')
    await page.getByLabel('Card number', { exact: true }).fill('4242424242424242')
    await shot('card-form')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(
      page.getByRole('list', { name: 'Vault items' }).getByText('Travel card')
    ).toBeVisible()
    await page.getByRole('button', { name: 'Vault security', exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Stay unlocked for' })).toContainText('7 days')
    await shot('security')

    await closeAndWait(app!)
    await open()
    await navButton(page, 'Vault').click()
    await expect(
      page.getByRole('list', { name: 'Vault items' }).getByText('Travel card')
    ).toBeVisible()
    await shot('open-after-restart')

    await page.getByRole('button', { name: 'Lock vault', exact: true }).click()
    await expect(page.getByText('Enter your master password to continue.')).toBeVisible()
    await shot('locked')
    await closeAndWait(app!)
    await open()
    await navButton(page, 'Vault').click()
    await expect(page.getByText('Enter your master password to continue.')).toBeVisible()
  })

  test('Features, cloud models and a connector with its key', async () => {
    await gotoSettings(page)
    await openSettingsSection(page, 'Features')
    await shot('features')
    await page.getByRole('switch', { name: 'Vault', exact: true }).scrollIntoViewIfNeeded()
    await shot('features-scrolled')

    await openSettingsSection(page, 'Remote model server')
    await page.getByRole('button', { name: 'OpenRouter', exact: true }).click()
    await expect(page.locator('#remote-server-address')).toHaveValue('https://openrouter.ai/api/v1')
    await shot('cloud-model')

    await page.locator('#remote-server-name').fill('My own server')
    await page.locator('#remote-server-address').fill(`${base}/v1`)
    await page.getByRole('button', { name: 'Test connection', exact: true }).click()
    await page.getByRole('button', { name: /^Other models/ }).click()
    for (const kind of ['image model', 'video model', 'transcription model'])
      await expect(page.getByRole('combobox', { name: kind })).toBeVisible()
    await page.getByRole('combobox', { name: 'video model' }).scrollIntoViewIfNeeded()
    await shot('other-models-video')

    await navButton(page, 'Connectors').click()
    await page.getByRole('button', { name: 'Custom', exact: true }).click()
    await page.getByPlaceholder('Name', { exact: true }).fill('Team notes')
    await page.getByPlaceholder('https://mcp.example.com/endpoint').fill(`${base}/mcp`)
    await page.getByRole('radio', { name: 'API key', exact: true }).click()
    await page.getByLabel('API key', { exact: true }).fill('made-up-key')
    await page.getByLabel('Header', { exact: true }).fill('X-API-Key')
    await shot('connector-key')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(page.getByText('Team notes').first()).toBeVisible()
    await expect
      .poll(() => seen.filter((s) => s.url === '/mcp' && s.key === 'made-up-key').length)
      .toBeGreaterThan(1)
    await expect.poll(() => toolLists).toBeGreaterThan(0)
    await shot('connector-added')
  })
})
