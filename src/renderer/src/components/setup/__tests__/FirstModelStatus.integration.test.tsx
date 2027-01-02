// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STARTER_CHAT_MODEL_ID, type SetupProgress } from '../../../../../shared/setup-contract'
import { FirstModelStatus } from '../FirstModelStatus'

let say: (progress: SetupProgress) => void
let starts: number

beforeEach(() => {
  starts = 0
  // The Electron preload bridge is the external boundary.
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      onSetupProgress: (listener: typeof say) => {
        say = listener
        return () => {}
      },
      setupQuickStart: async () => {
        starts++
        return { success: true }
      }
    }
  })
})
afterEach(() => cleanup())

const modelId = STARTER_CHAT_MODEL_ID
const stopped = 'The connection dropped. Try again to carry on from here.'
const tell = (...steps: SetupProgress[]): void => act(() => steps.forEach((step) => say(step)))

describe('the first chat model on its way', () => {
  it('a download that stopped can be carried on from the chat', async () => {
    render(<FirstModelStatus />)
    tell(
      { phase: 'download', message: 'Downloading', percent: 40, modelId },
      { phase: 'error', message: stopped, modelId }
    )
    expect(screen.getByRole('alert').textContent).toBe(stopped)
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(starts).toBe(1)
    expect(screen.queryByRole('alert')).toBeNull()
    tell({ phase: 'download', message: 'Downloading', percent: 41, modelId })
    expect(screen.getByRole('status').textContent).toContain('41%')
  })

  it('offers no button when trying again here would not help', () => {
    render(<FirstModelStatus />)
    tell(
      { phase: 'start', message: 'Starting', modelId },
      { phase: 'error', message: "It didn't start. Restart it in Settings.", modelId }
    )
    expect(screen.queryByRole('button')).toBeNull()
    // Someone chose this one in setup: starting over would get the starter model instead.
    tell(
      { phase: 'download', message: 'Downloading', modelId: 'their-own-choice' },
      { phase: 'error', message: stopped, modelId: 'their-own-choice' }
    )
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows a download setup is not running, such as one that carries on after reopening', () => {
    // A download that has just started again can still report 0 %; its bytes say where it is.
    const bytes = { downloadedBytes: 3.7e8, totalBytes: 1e9, percent: 0 }
    const download = { modelId, modelName: 'LFM3 VL 2B', status: 'downloading', ...bytes } as const
    const { rerender } = render(<FirstModelStatus download={download} />)
    expect(screen.getByRole('status').textContent).toContain('LFM3 VL 2B')
    expect(screen.getByRole('status').textContent).toContain('37%')
    rerender(<FirstModelStatus download={null} />)
    expect(screen.queryByRole('status')).toBeNull()
  })
})
