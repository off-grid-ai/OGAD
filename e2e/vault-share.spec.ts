import { _electron as electron, expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { launchOffGrid, targetIsPackaged } from './helpers/launch'
import { completeOnboarding } from './helpers/onboarding'
import { createVaultThroughGate } from './helpers/vault'

// All values belong to this temporary demo profile. No personal profile or real login is used.
const MASTER_PASSWORD = 'Demo-vault-master-2026!'
const LOGIN = {
  title: '[test] Streaming',
  username: 'demo@example.com',
  password: 'Demo-pass-4417!'
}
const SHOTS = process.env.OFFGRID_E2E_SHOTS ?? path.resolve('e2e/screenshots')

let app: Awaited<ReturnType<typeof electron.launch>> | null = null
let page: Page
let profileDir: string | undefined
let relay: http.Server | undefined

/**
 * The network boundary: an in-memory stand-in for getoffgridai.co/api/share with the same
 * contract (create, open once, take back). It only ever sees the sealed envelope.
 */
const startRelay = async (): Promise<{ server: http.Server; url: string; seen: string[] }> => {
  const shares = new Map<string, { envelope: string; revokeToken: string }>()
  const seen: string[] = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const reply = (status: number, body?: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(body === undefined ? '' : JSON.stringify(body))
      }
      const id = req.url?.match(/^\/api\/share\/([A-Za-z0-9_-]{22})\/$/)?.[1]
      if (req.method === 'POST' && req.url === '/api/share/') {
        const { envelope, days } = JSON.parse(raw) as { envelope: string; days: number }
        seen.push(envelope)
        const newId = Math.random().toString(36).slice(2).padEnd(22, 'x').slice(0, 22)
        const revokeToken = `revoke-${newId}`
        shares.set(newId, { envelope, revokeToken })
        return reply(200, { id: newId, revokeToken, expiresAt: Date.now() + days * 86_400_000 })
      }
      if (id && req.method === 'POST') {
        const share = shares.get(id)
        shares.delete(id)
        return share ? reply(200, { envelope: share.envelope }) : reply(404, { error: 'gone' })
      }
      if (id && req.method === 'DELETE') {
        const share = shares.get(id)
        if (!share || share.revokeToken !== req.headers['x-revoke-token'])
          return reply(404, { error: 'gone' })
        shares.delete(id)
        return reply(204)
      }
      reply(404, { error: 'gone' })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}

const shot = (name: string): Promise<Buffer> =>
  page.screenshot({ path: path.join(SHOTS, `vault-share-${name}.png`) })

test.describe('Vault share links', () => {
  test.skip(!fs.existsSync(path.resolve('pro/package.json')), 'Pro is required for the Vault.')
  test.skip(targetIsPackaged(), 'This source test uses OFFGRID_PRO=1 to activate Pro.')
  test.setTimeout(240_000)

  let seen: string[] = []

  test.beforeEach(async () => {
    const started = await startRelay()
    relay = started.server
    seen = started.seen
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-vault-share-'))
    fs.mkdirSync(SHOTS, { recursive: true })
    app = await launchOffGrid({
      env: {
        ...process.env,
        OFFGRID_USER_DATA: profileDir,
        OFFGRID_PRO: '1',
        OFFGRID_SEED: '',
        OFFGRID_SEED_PRO: '',
        OFFGRID_SHARE_RELAY: started.url,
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
    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('button', { name: 'Vault', exact: true })
      .click()
    await createVaultThroughGate(page, MASTER_PASSWORD)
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
      relay?.close()
      relay = undefined
      if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true })
      profileDir = undefined
    }
  })

  test('shares a login as a passphrase link, opens it once into a new item, and takes a link back', async () => {
    // A login, made the way a person makes one.
    await page.getByTitle('New entry', { exact: true }).click()
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill(LOGIN.title)
    await page.getByRole('textbox', { name: 'Username / Email', exact: true }).fill(LOGIN.username)
    await page.getByLabel('Password', { exact: true }).fill(LOGIN.password)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('heading', { name: LOGIN.title, exact: true })).toBeVisible()

    // Share: a login asks for a passphrase by default.
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('radiogroup', { name: 'Expires after' })).toBeVisible()
    await expect(dialog.getByRole('checkbox')).toBeChecked()
    // The passphrase is made just after the dialog opens; Create link waits for it too.
    const passphraseField = dialog.getByLabel('Passphrase', { exact: true })
    await expect(passphraseField).toHaveValue(/\S{4,}/)
    const passphrase = await passphraseField.inputValue()
    await shot('dialog')

    await dialog.getByRole('button', { name: 'Create link', exact: true }).click()
    const linkText = dialog.getByTestId('vault-share-link')
    await expect(linkText).toHaveText(/\/s\/[A-Za-z0-9_-]{22}\/#[A-Za-z0-9_-]{43}$/)
    const link = (await linkText.textContent())!.trim()
    await shot('link')

    // The relay saw only sealed bytes: no password, no username, no key.
    expect(seen).toHaveLength(1)
    const key = link.split('#')[1]
    for (const secret of [LOGIN.password, LOGIN.username, key])
      expect(seen[0]).not.toContain(secret)

    await dialog.getByRole('button', { name: 'Done', exact: true }).click()

    // The receiving side: Shared links, paste, confirm, passphrase, preview, save.
    await page.getByRole('button', { name: 'Shared links', exact: true }).click()
    await expect(
      page.getByRole('list', { name: 'Links you sent' }).getByRole('listitem')
    ).toHaveCount(1)
    await shot('panel')

    await page.getByLabel('Share link', { exact: true }).fill(link)
    await page.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(page.getByTestId('vault-share-confirm')).toBeVisible()
    await shot('confirm')

    await page.getByRole('button', { name: 'Open it', exact: true }).click()
    await page.getByLabel('Passphrase', { exact: true }).fill('wrong-pass-phrase')
    await page.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(page.getByRole('alert')).toBeVisible()
    await shot('wrong-passphrase')

    await page.getByLabel('Passphrase', { exact: true }).fill(passphrase)
    await page.getByRole('button', { name: 'Unlock', exact: true }).click()
    const preview = page.getByTestId('vault-share-preview')
    await expect(preview).toContainText(LOGIN.title)
    await expect(preview).not.toContainText(LOGIN.password)
    await shot('preview')

    await preview.getByRole('button', { name: 'Save to Vault', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Open another', exact: true })).toBeVisible()
    await shot('saved')

    // A link opens once: the same link now reports it is gone.
    await page.getByRole('button', { name: 'Open another', exact: true }).click()
    await page.getByLabel('Share link', { exact: true }).fill(link)
    await page.getByRole('button', { name: 'Open', exact: true }).click()
    await page.getByRole('button', { name: 'Open it', exact: true }).click()
    await expect(page.getByRole('alert')).toBeVisible()
    // A used-up link offers no pointless retry: the paste box is back.
    await expect(page.getByRole('button', { name: 'Open it', exact: true })).toHaveCount(0)
    await shot('used-up')
    // A new link starts clean: the last link's error does not sit under it.
    await page.getByLabel('Share link', { exact: true }).fill('https://example.com/not-a-share')
    await expect(page.getByRole('alert')).toHaveCount(0)
    await page.getByLabel('Share link', { exact: true }).fill('')

    // Take back: the sent link leaves the list.
    await page.getByRole('button', { name: 'Take back', exact: true }).first().click()
    await expect(page.getByRole('list', { name: 'Links you sent' })).toHaveCount(0)
    await shot('taken-back')
  })
})
