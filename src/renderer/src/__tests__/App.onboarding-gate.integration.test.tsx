// @vitest-environment jsdom
//
// Onboarding shows only to a new person. Its flag lives in browser storage, which an update can lose
// (Linux, 29 Dec: the new AppImage started before the old one quit and Local Storage was recreated)
// while the profile keeps every chat and model. Without the flag, main says whether the profile
// already holds them: then the app opens as usual and the flag is written back. This mounts the real
// App; only the preload/browser boundary is faked.

import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearProFeaturesRenderer } from '../bootstrap/loadProFeaturesRenderer'
import { TooltipProvider } from '../components/ui/tooltip'
import {
  installAppBoundary,
  installAppBrowserBoundary,
  installAppStorage
} from './harness/app-boundary'

let App: typeof import('../App').default

function renderApp(): void {
  render(
    <TooltipProvider>
      <App />
    </TooltipProvider>
  )
}

describe('<App/> onboarding gate', () => {
  beforeAll(async () => {
    installAppBoundary()
    installAppBrowserBoundary()
    ;({ default: App } = await import('../App'))
  }, 30_000)

  beforeEach(() => {
    window.history.replaceState(null, '', '/models')
    installAppBrowserBoundary()
  })

  afterEach(() => {
    cleanup()
    clearProFeaturesRenderer()
    vi.unstubAllGlobals()
  })

  it('opens the app for a person whose profile has chats, and writes the flag back', async () => {
    const storage = installAppStorage()
    installAppBoundary({ isPro: false, hasUserData: async () => true })
    renderApp()
    await waitFor(() => expect(document.querySelector('[data-route-host]')).not.toBeNull())
    expect(storage.getItem('onboarding_completed')).toBe('true')
  }, 30_000)

  it('opens the app for that person even when browser storage refuses the write', async () => {
    const storage = installAppStorage()
    storage.setItem = () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    }
    installAppBoundary({ isPro: false, hasUserData: async () => true })
    renderApp()
    await waitFor(() => expect(document.querySelector('[data-route-host]')).not.toBeNull())
  }, 30_000)

  it('shows onboarding to a new person', async () => {
    const storage = installAppStorage()
    installAppBoundary({ isPro: false, hasUserData: async () => false })
    renderApp()
    await waitFor(() => expect(document.querySelector('h1')).not.toBeNull())
    expect(document.querySelector('[data-route-host]')).toBeNull()
    expect(storage.getItem('onboarding_completed')).toBeNull()
  }, 30_000)

  it('shows onboarding when main cannot answer', async () => {
    installAppStorage()
    installAppBoundary({
      isPro: false,
      hasUserData: async () => {
        throw new Error('no handler')
      }
    })
    renderApp()
    await waitFor(() => expect(document.querySelector('h1')).not.toBeNull())
    expect(document.querySelector('[data-route-host]')).toBeNull()
  }, 30_000)
})
