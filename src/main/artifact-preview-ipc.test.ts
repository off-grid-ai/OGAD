import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) =>
      handlers.set(channel, fn)
  }
}))

import { setupArtifactPreviewIpc } from './artifact-preview-ipc'
import { createArtifactPreview, MAX_ARTIFACT_PREVIEWS_PER_OWNER } from './artifact-preview'

describe('artifact previews of a window whose page crashed', () => {
  beforeEach(() => handlers.clear())

  it('are revoked, so the reloaded page can open new previews again', () => {
    setupArtifactPreviewIpc()
    const sender = Object.assign(new EventEmitter(), { id: 4242 })
    const create = handlers.get('artifacts:preview:create')!
    for (let i = 0; i < MAX_ARTIFACT_PREVIEWS_PER_OWNER; i++) create({ sender }, `<p>${i}</p>`)
    expect(() => createArtifactPreview('<p>one more</p>', 4242)).toThrow()

    sender.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })

    expect(() => create({ sender }, '<p>after the crash</p>')).not.toThrow()
  })
})
