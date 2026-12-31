// @vitest-environment jsdom
// An app update is for everyone, so its notices show without Pro.

import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  installAppBoundary,
  installAppBrowserBoundary,
  installAppStorage
} from './harness/app-boundary'

let App: typeof import('../App').default
let staged: string | null = null
type Progress = { status: string; version: string; notInstalled?: boolean }
let progress: Progress | null = null
let updaterReady = true
let publish: ((progress: Progress) => void) | null = null

describe('<App/> update notices on the free app', () => {
  beforeAll(async () => {
    installAppBoundary({
      isPro: false,
      getStagedUpdateVersion: async () => staged,
      updateDownloadProgress: async () => {
        if (!updaterReady) throw new Error("No handler registered for 'update:download-progress'")
        return progress
      },
      onUpdateDownloadProgress: (listener: (progress: Progress) => void) => {
        publish = listener
        return () => {
          publish = null
        }
      }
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
    updaterReady = true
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
    progress = { status: 'failed', version: '0.0.104', notInstalled: true }
    render(<App />)
    expect((await screen.findByRole('alert')).textContent).toContain(
      "Version 0.0.104 didn't install."
    )
    expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull()
  }, 30_000)

  it('says so when the window opens before the updater can answer', async () => {
    updaterReady = false
    render(<App />)
    await waitFor(() => expect(publish).not.toBeNull())
    act(() => publish!({ status: 'failed', version: '0.0.104', notInstalled: true }))
    expect((await screen.findByRole('alert')).textContent).toContain(
      "Version 0.0.104 didn't install."
    )
  }, 30_000)

  it('does not call a failed download an install that failed', async () => {
    progress = { status: 'failed', version: '0.0.104' }
    staged = '0.0.103'
    render(<App />)
    await screen.findByRole('button', { name: 'Restart to update' })
    expect(screen.queryByText(/didn't install/)).toBeNull()
  }, 30_000)
})
