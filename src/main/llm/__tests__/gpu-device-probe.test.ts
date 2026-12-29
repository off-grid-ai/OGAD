import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  hasGpuDevice,
  listedGpuMemoryMB,
  offloadedGpuLayers,
  offloadedLayerShare,
  listedSdGpu,
  sdDeviceAvailable
} from '../gpu-device-probe'

describe('hasGpuDevice', () => {
  it('accepts an enumerated Vulkan GPU', () => {
    expect(hasGpuDevice('Available devices:\n  Vulkan0: NVIDIA GeForce RTX 4060', 'Vulkan')).toBe(
      true
    )
    expect(hasGpuDevice('Available devices:\n  Vulkan1: AMD Radeon', 'Vulkan')).toBe(true)
  })

  it('accepts CUDA only when a CUDA device is listed', () => {
    expect(hasGpuDevice('Available devices:\n  CUDA0: NVIDIA GeForce RTX 4060', 'CUDA')).toBe(true)
    expect(hasGpuDevice('Available devices:\n  Vulkan0: NVIDIA GeForce RTX 4060', 'CUDA')).toBe(
      false
    )
  })

  it('rejects a binary that can only run on the CPU', () => {
    expect(hasGpuDevice('Available devices:\n  (none)', 'Vulkan')).toBe(false)
    expect(hasGpuDevice('Available devices:\n  CPU0: x86_64', 'CUDA')).toBe(false)
    expect(hasGpuDevice('failed to list devices', 'CUDA')).toBe(false)
    expect(hasGpuDevice('Available devices:\n  Vulkan0: llvmpipe (LLVM 15.0.7)', 'Vulkan')).toBe(
      false
    )
    expect(
      hasGpuDevice('Available devices:\n  Vulkan0: Microsoft Basic Render Driver', 'Vulkan')
    ).toBe(false)
  })
})

describe('offloadedGpuLayers', () => {
  it('reads the engine confirmation after a model load', () => {
    expect(offloadedGpuLayers('llama_model_load_tensors: offloaded 25/25 layers to GPU')).toBe(25)
    expect(offloadedGpuLayers('offloaded 0/25 layers to GPU')).toBe(0)
  })

  it('does not infer offload from a device list or requested layer count', () => {
    expect(offloadedGpuLayers('Available devices:\n  CUDA0: NVIDIA RTX 4060')).toBeNull()
    expect(offloadedGpuLayers('n_gpu_layers = 99')).toBeNull()
  })
})

describe('listedGpuMemoryMB', () => {
  it("reads the largest card of the backend from llama.cpp's device list", () => {
    const listing =
      'Available devices:\n  Vulkan0: NVIDIA GeForce RTX 3060 (Rev 1) (12288 MiB, 11800 MiB free)\n  Vulkan1: Intel UHD (4096 MiB, 4000 MiB free)'
    expect(listedGpuMemoryMB(listing, 'Vulkan')).toBe(12288)
    expect(listedGpuMemoryMB(listing, 'CUDA')).toBeNull()
    expect(listedGpuMemoryMB('failed to list devices', 'Vulkan')).toBeNull()
  })

  it('never reads a software Vulkan device, which reports host RAM, as GPU memory', () => {
    const listing =
      'Available devices:\n  Vulkan0: NVIDIA GeForce RTX 3060 (12288 MiB, 11800 MiB free)\n  Vulkan1: llvmpipe (LLVM 17.0.6, 256 bits) (64000 MiB, 64000 MiB free)'
    expect(listedGpuMemoryMB(listing, 'Vulkan')).toBe(12288)
    expect(
      listedGpuMemoryMB(
        'Available devices:\n  Vulkan0: llvmpipe (32000 MiB, 32000 MiB free)',
        'Vulkan'
      )
    ).toBeNull()
  })
})

describe('offloadedLayerShare', () => {
  it('reads the placed and total layers from the last load', () => {
    expect(offloadedLayerShare('load_tensors: offloaded 31/49 layers to GPU')).toEqual({
      layers: 31,
      total: 49
    })
    expect(offloadedLayerShare('Available devices:')).toBeNull()
  })
})

describe('listedSdGpu', () => {
  // Real `sd-cli --list-devices` output from the RTX PRO 6000 workstation.
  const cuda =
    'ggml_cuda_init: found 1 CUDA devices (Total VRAM: 97246 MiB):\n  Device 0: NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition, compute capability 12.0\nCUDA0\tNVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition\nCPU\tAMD Ryzen 9 9950X 16-Core Processor'
  const vulkan =
    'load_backend: loaded Vulkan backend\nVulkan0\tNVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition\nVulkan1\tAMD Ryzen 9 9950X 16-Core Processor (RADV RAPHAEL_MENDOCINO)\nCPU\tAMD Ryzen 9 9950X 16-Core Processor'
  it('names the first GPU of the build', () => {
    expect(listedSdGpu(cuda, 'CUDA')).toBe(
      'NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition'
    )
    expect(listedSdGpu(vulkan, 'Vulkan')).toBe(
      'NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition'
    )
  })
  it('names nothing for a build with no device of its own, or only a software renderer', () => {
    expect(listedSdGpu('CPU\tAMD Ryzen 9', 'CUDA')).toBeNull()
    expect(listedSdGpu('Vulkan0\tllvmpipe (LLVM 19.1.7, 256 bits)\nCPU\tx', 'Vulkan')).toBeNull()
  })
})

describe.skipIf(process.platform === 'win32')('sdDeviceAvailable', () => {
  let dir = ''
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it.each([
    ['a graphics card', "printf 'Vulkan0\\tSome Card\\nCPU\\tSome Processor\\n'", true],
    ['only the processor', "printf 'CPU\\tSome Processor\\n'", false],
    [
      'only a software renderer',
      "printf 'Vulkan0\\tllvmpipe (LLVM 20.1)\\nCPU\\tSome Processor\\n'",
      false
    ],
    ['nothing', 'exit 0', true],
    ['nothing, because the build cannot answer', 'exit 1', true]
  ])('a picture engine that lists %s', async (_what, script, expected) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-probe-'))
    const engine = path.join(dir, 'sd-cli')
    fs.writeFileSync(engine, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    expect(await sdDeviceAvailable(engine, 'Vulkan', process.platform)).toBe(expected)
  })
})
