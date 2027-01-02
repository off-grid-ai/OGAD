// How a task runs is decided once, when it starts, from what is installed. Real settings, catalog and task gate.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionRecord } from '@offgrid/use'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-task-strategy-'))
const previous = process.env.OFFGRID_DATA_DIR
process.env.OFFGRID_DATA_DIR = PROFILE
vi.mock('electron', () => ({
  app: {
    getPath: () => process.env.OFFGRID_DATA_DIR,
    isPackaged: false,
    getAppPath: () => process.cwd()
  },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { writeGguf } from '../../__tests__/harness/fake-llama-engine'
import { withRemoteScreenGate } from '../../actions/remote-screen-gate'
import { currentRemoteScreenTaskSession } from '../../actions/remote-screen-session'
import { getComputerUseSettings, setComputerUseSettings } from '../../computer-use-settings'
import { llm } from '../../llm'
import { getComputerUseActiveModelProjection } from '../vision-task-model-strategy'
import type { ComputerUseModelStrategy } from '../../../shared/computer-use-settings'

const POINTING_MODEL = 'mradermacher/UI-TARS-1.5-7B-GGUF'
const POINTING_FILES = ['UI-TARS-1.5-7B.Q4_K_M.gguf', 'UI-TARS-1.5-7B.mmproj-f16.gguf']

const action: ActionRecord = {
  id: 'task-1',
  type: 'computer_use',
  intent: 'Click the Blue button',
  args: { goal: 'Click the Blue button' },
  risk: 'navigate',
  source: 'chat',
  payloadHash: '0'.repeat(64),
  idempotencyKey: 'task-1',
  attempts: 0,
  attemptLog: [],
  state: 'ready',
  createdAt: 1,
  updatedAt: 1
}

/** Start a task through the product's gate. Returns the way it runs, or why it did not start. */
async function startTask(): Promise<string | undefined> {
  let ran: string | undefined
  const result = await withRemoteScreenGate('computer_use', async () => {
    ran = currentRemoteScreenTaskSession()?.modelStrategy
    return { ok: true, effectId: 'done' }
  })(action)
  return ran ?? result.detail
}

function chatModel(readsPictures: boolean): void {
  llm.useRuntimeModel({
    id: 'chat/model',
    primary: 'chat.gguf',
    mmproj: readsPictures ? 'chat-mmproj.gguf' : null
  })
}

beforeEach(() => {
  for (const file of POINTING_FILES) fs.rmSync(path.join(llm.getModelsDir(), file), { force: true })
  for (const file of ['chat.gguf', 'chat-mmproj.gguf']) writeGguf(llm.getModelsDir(), file)
  chatModel(true)
})
afterAll(() => {
  if (previous === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previous
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

describe('how a task runs', () => {
  it.each<[ComputerUseModelStrategy, ComputerUseModelStrategy]>([
    ['text_plus_specialist', 'same_as_chat'],
    ['separate_specialist', 'same_as_chat'],
    ['decision_plus_specialist', 'decision_plus_reasoning'],
    ['same_as_chat', 'same_as_chat'],
    ['decision_plus_reasoning', 'decision_plus_reasoning']
  ])('%s runs as %s with no pointing model, and as saved with one', async (saved, without) => {
    setComputerUseSettings({ ...getComputerUseSettings(), modelStrategy: saved })
    expect(await startTask()).toBe(without)
    expect((await getComputerUseActiveModelProjection()).strategy).toBe(without)

    for (const file of POINTING_FILES) writeGguf(llm.getModelsDir(), file)
    setComputerUseSettings({ ...getComputerUseSettings(), groundingModelId: POINTING_MODEL })
    expect(await startTask()).toBe(saved)
    expect((await getComputerUseActiveModelProjection()).strategy).toBe(saved)
    expect(getComputerUseSettings().modelStrategy).toBe(saved)
  })

  it('refuses before the task starts when Chat cannot read pictures, and says what to do', async () => {
    setComputerUseSettings({ ...getComputerUseSettings(), modelStrategy: 'text_plus_specialist' })
    chatModel(false)
    expect(await startTask()).toMatch(/can’t read pictures.*Open Models/)
  })
})
