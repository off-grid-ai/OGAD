import { expect, type Page } from '@playwright/test'

/**
 * Click through onboarding into the app shell.
 *
 * Two failure modes this exists to prevent, both seen in the suite:
 *
 * 1. Racing the first paint. Specs looped `if (!visible) break` immediately after
 *    domcontentloaded, so if onboarding had not rendered yet the loop exited on step 0 and
 *    left the app sitting on onboarding — every later nav lookup then timed out against the
 *    onboarding DOM. We wait for the CTA to appear before stepping.
 *
 * 2. A CTA regex that misses the last step. meeting-transcription.spec.ts matched
 *    /Continue|Start using Off Grid AI Desktop/, but the final button renders
 *    'Start using Off Grid AI' (src/renderer/src/components/Onboarding.tsx), so the last step
 *    never got clicked. One shared matcher means one place to keep in sync.
 *
 * NOTE: the button copy is 'Start using Off Grid AI' while the product name is 'Off Grid AI
 * Desktop'. Matched as-is here rather than changing user-facing copy from a test fix.
 */
const ONBOARDING_CTA = /^(Continue|Show me how it works|Start chatting|Start using Off Grid AI)/i
// The picks steps keep Continue disabled until something is picked. Journeys that test the shell
// leave picks empty, which the user does with this control.
const SKIP_PICKS = /^Skip, I'll set it up$/i

const dismissOptionalSetupNudge = async (page: Page): Promise<void> => {
  const dismiss = page.getByRole('button', { name: 'Dismiss', exact: true })
  const visible = await dismiss
    .waitFor({ state: 'visible', timeout: 5_000 })
    .then(() => true)
    .catch(() => false)
  // The setup notice can also close by itself when the model becomes ready during startup, and a
  // click can land while it is still moving in. Click until it is gone, whichever way it goes.
  if (visible)
    await expect(async () => {
      if (await dismiss.isVisible()) await dismiss.click({ timeout: 2_000 })
      await expect(dismiss).toBeHidden({ timeout: 1_000 })
    }).toPass({ timeout: 15_000 })
}

export const completeOnboarding = async (page: Page, maxSteps = 10): Promise<void> => {
  const cta = page.getByRole('button', { name: ONBOARDING_CTA }).first()
  // An existing/seeded profile may skip onboarding entirely — that is not a failure.
  const skip = page.getByRole('button', { name: SKIP_PICKS }).first()
  const onOnboarding = await cta
    .or(skip)
    .first()
    .waitFor({ state: 'visible', timeout: 10_000 })
    .then(() => true)
    .catch(() => false)
  if (onOnboarding) {
    for (let step = 0; step < maxSteps; step += 1) {
      if (await skip.isVisible().catch(() => false)) {
        await skip.click().catch(() => {})
      } else if (await cta.isVisible().catch(() => false)) {
        await cta.click().catch(() => {})
      } else break
      await page.waitForTimeout(350)
    }
    await expect(skip).toBeHidden()
    // Reaching the shell is the point of this helper — assert it rather than hoping.
    await expect(cta).toBeHidden()
  }

  // Neither Skip nor a seeded profile (one with a model, which opens straight into the app)
  // answers analytics, so the app asks after the first reply and its dialog covers the chat.
  // Answer it the way Not now does; analytics journeys own that prompt.
  await page.evaluate(() => window.api.analytics.dismissPrompt())

  // Most journeys test the app shell, not first-model setup. A fresh profile has no
  // model, so PermissionGate shows its non-blocking setup nudge over that shell. Dismiss
  // it through the real user control once here. The dedicated onboarding journey keeps
  // owning model-setup coverage without every other spec carrying this precondition.
  await dismissOptionalSetupNudge(page)
}
