import { describe, expect, it } from 'vitest'
import { npuEngineUsable } from '../npu-engine-usable'

// Candidates as backend-facts.ts builds them on Windows: the id is the binary's full path.
const openvino = {
  id: 'C:\\Program Files\\Off Grid AI\\resources\\bin\\llama-openvino\\llama-server.exe',
  backend: 'intel-npu' as const
}
const vulkan = {
  id: 'C:\\Program Files\\Off Grid AI\\resources\\bin\\llama-vulkan\\llama-server.exe',
  backend: 'vulkan' as const,
  usable: true
}

describe('npuEngineUsable', () => {
  it('finds the OpenVINO engine by its backend, though its id is a full path', () => {
    expect(npuEngineUsable([vulkan, { ...openvino, usable: true }])).toBe(true)
  })

  it('says no when the NPU engine is there but cannot run (no device or an old driver)', () => {
    expect(npuEngineUsable([vulkan, { ...openvino, usable: false }])).toBe(false)
  })

  it('says no when only GPU and CPU engines are installed', () => {
    expect(npuEngineUsable([vulkan])).toBe(false)
  })
})
