// @vitest-environment node
/**
 * A /v1/run request plans a device; the chat server already running on another one is started again there.
 * On an Intel laptop an NPU request loads chat on the NPU, and the next request without a device plans the
 * Arc GPU (Vulkan), so the server moves back instead of staying on the slower NPU.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-runs-off-ladder-'))
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] }
}))

const { runsOffLadder } = await import('../backend-facts')

const vulkan = { path: 'bin/llama-vulkan/llama-server.exe', backend: 'vulkan' as const, cpuOnly: false }
const npu = { path: 'bin/llama-openvino/llama-server.exe', backend: 'intel-npu' as const, cpuOnly: false }
const cpu = { path: 'bin/llama/llama-server.exe', backend: 'cpu' as const, cpuOnly: true }

describe('runsOffLadder', () => {
  it('moves a server left on the NPU when the request plans the GPU', () => {
    expect(runsOffLadder('intel-npu', [vulkan, cpu])).toBe(true)
  })

  it('moves a server on the GPU when the request asks for the NPU', () => {
    expect(runsOffLadder('vulkan', [npu, vulkan, cpu])).toBe(true)
  })

  it('keeps a server already on the planned device', () => {
    expect(runsOffLadder('vulkan', [vulkan, cpu])).toBe(false)
    expect(runsOffLadder('cpu', [cpu])).toBe(false)
  })

  it('keeps the server when nothing runs yet or no engine is planned', () => {
    expect(runsOffLadder(undefined, [vulkan])).toBe(false)
    expect(runsOffLadder('vulkan', [])).toBe(false)
  })
})
