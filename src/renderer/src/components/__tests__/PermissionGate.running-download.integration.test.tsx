// @vitest-environment jsdom

/**
 * The app reopened while its first chat model was still downloading. No setup runs in this process, so
 * only the download list knows. The card names the model and how far it is. The preload API is the only fake.
 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { PermissionGate } from '../PermissionGate'

afterEach(cleanup)

const open = (downloads: object[]): { tell: (rows: object[]) => Promise<void> } => {
  let rows = downloads
  const listeners: ((progress: { status?: string }) => void)[] = []
  ;(window as unknown as { api: unknown }).api = {
    isPro: false,
    getPermissionStatus: async () => ({ allGranted: true }),
    checkModelStatus: async () => ({ downloaded: false, modelsDir: '/tmp/models' }),
    onSetupProgress: () => () => undefined,
    onModelProgress: () => () => undefined,
    listDownloads: async () => rows,
    getModelCatalog: async () => ({ models: [{ id: 'chat', kind: 'vision' }] }),
    onModelDownloadProgress: (listener: (typeof listeners)[number]) => {
      listeners.push(listener)
      return () => undefined
    }
  }
  render(
    <PermissionGate>
      <p>Chat</p>
    </PermissionGate>
  )
  return {
    tell: (next) =>
      act(async () => {
        rows = next
        listeners.forEach((listener) => listener({ status: 'failed' }))
        await Promise.resolve()
      })
  }
}

const row = { modelId: 'chat', modelName: 'LFM3 VL 2B', totalBytes: 2e9, downloadedBytes: 7.4e8 }

it('shows the download that carries on after reopening, from the first moment', async () => {
  // Saved as cut off; it starts again a few seconds after the app opens.
  const { tell } = open([{ ...row, percent: 37, status: 'failed', carriesOn: true }])
  await screen.findByText('Getting LFM3 VL 2B ready')
  expect(screen.queryByText('Set up your local AI')).toBeNull()
  await tell([{ ...row, percent: 41, status: 'downloading' }])
  await screen.findByText('Getting LFM3 VL 2B ready')
  // It stopped for good: setting up is the next step again.
  await tell([{ ...row, percent: 41, status: 'failed' }])
  await screen.findByText('Set up your local AI')
})

it('offers setup when nothing is on its way', async () => {
  open([])
  await screen.findByText('Set up your local AI')
})
