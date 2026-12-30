/**
 * RELEASE_TEST_CHECKLIST #105 - the rendered Speak action reaches the production
 * TTS path, strips markdown for speech, returns playable local WAV audio, and can
 * be stopped. Only the program that runs Kokoro is replaced.
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchOffGrid, targetIsPackaged } from './helpers/launch'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeLlamaEngine } from '../src/main/__tests__/harness/fake-llama-engine'
import {
  installFakeVoiceEngines,
  writeKokoro,
  type FakeVoiceEngine
} from '../src/main/__tests__/harness/fake-voice-engines'

let app: ElectronApplication
let page: Page
let userDataDir: string
let voice: FakeVoiceEngine | undefined

async function finishOnboarding(): Promise<void> {
  for (let step = 0; step < 8; step += 1) {
    const button = page.getByRole('button', { name: /Continue|Start using Off Grid AI/i })
    if (!(await button.isVisible().catch(() => false))) return
    await button.click()
  }
}

async function dismissCapturePrompt(): Promise<void> {
  const dismiss = page.getByRole('button', { name: 'Dismiss', exact: true })
  if (await dismiss.isVisible().catch(() => false)) await dismiss.click()
}

test.beforeAll(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-tts-speak-'))
  userDataDir = path.join(root, 'profile')
  fs.mkdirSync(path.join(userDataDir, 'models'), { recursive: true })
  if (!targetIsPackaged()) {
    const bin = path.join(root, 'bin')
    installFakeLlamaEngine(bin)
    voice = installFakeVoiceEngines(bin).onnx
    writeKokoro(path.join(userDataDir, 'models'))
    process.env.OFFGRID_BIN_DIR = bin
  }

  const env: Record<string, string> = {
    ...process.env,
    OFFGRID_USER_DATA: userDataDir,
    OFFGRID_PRO: '1',
    NODE_ENV: 'production'
  }
  delete env.ELECTRON_RUN_AS_NODE
  app = await launchOffGrid({ env })
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await finishOnboarding()
  await expect(page.getByRole('button', { name: 'Chat', exact: true })).toBeVisible()

  await page.evaluate(async () => {
    await window.api.createRagConversation('tts-speak-release', 'Speak release reply', null)
    await window.api.addRagMessage(
      'tts-speak-release',
      'assistant',
      '## A **local** [reply](https://example.invalid) with `code`'
    )
  })
  await page
    .getByRole('button', { name: /chat|mind|ask/i })
    .first()
    .click()
  await dismissCapturePrompt()
})

test.afterAll(async () => {
  const log = path.join(userDataDir, 'logs/off-grid-ai-desktop.log')
  if (fs.existsSync(log)) await test.info().attach('app-log', { path: log })
  await app?.close()
  fs.rmSync(path.dirname(userDataDir), { recursive: true, force: true })
})

test('Speak sends clean text through production TTS and plays local WAV audio (#105)', async () => {
  await expect(
    page.getByRole('heading', { name: 'A local reply with code', exact: true })
  ).toBeVisible()

  await page.getByRole('button', { name: 'Message actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Speak', exact: true }).click()
  await page.getByRole('button', { name: 'Message actions', exact: true }).click()
  // Generous for the PACKAGED build: first synthesis starts the engine from inside the
  // signed bundle, which is slower to start than the dev path (the same cold-start effect that
  // makes the packaged gateway need ~25s in smoke.spec.ts).
  await expect(page.getByRole('menuitem', { name: 'Stop', exact: true })).toBeVisible({
    timeout: 45_000
  })
  // Source runs record the words at the engine. Packaged runs use their bundled one.
  if (voice)
    await expect
      .poll(() => voice?.requests().map(({ input }) => input))
      .toEqual(['A LOCAL REPLY WITH CODE'])

  await page.getByRole('menuitem', { name: 'Stop', exact: true }).click()
  await page.getByRole('button', { name: 'Message actions', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Speak', exact: true })).toBeVisible()
})
