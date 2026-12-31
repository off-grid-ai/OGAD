// @vitest-environment jsdom
// An app update is for everyone, so its notices show without Pro.

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  installAppBoundary,
  installAppBrowserBoundary,
  installAppStorage
} from './harness/app-boundary'

let App: typeof import('../App').default
let staged: string | null = null
let progress: { status: string; version: string } | null = null

describe('<App/> update notices on the free app', () => {
  beforeAll(async () => {
    installAppBoundary({
      isPro: false,
      getStagedUpdateVersion: async () => staged,
      updateDownloadProgress: async () => progress
    })
    installAppBrowserBoundary()
    ;({ default: App } = await import('../App'))
  }, 30_000)

  beforeEach(() => {
    installAppStorage().setItem('onboarding_completed', 'true')
    window.history.replaceState(null, '', '/models')
    installAppBrowserBoundary()
    staged = null
    progress = null
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('offers the restart once an update is downloaded', async () => {
    staged = '0.0.104'
    render(<App />)
    expect(await screen.findByRole('button', { name: 'Restart to update' })).toBeTruthy()
  }, 30_000)

  it('says an update did not install', async () => {
    progress = { status: 'failed', version: '0.0.104' }
    render(<App />)
    expect((await screen.findByRole('alert')).textContent).toContain(
      "Version 0.0.104 didn't install."
    )
    expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull()
  }, 30_000)
})
