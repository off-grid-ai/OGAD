/** Where the OpenVINO build of llama.cpp ran, read from its own log (lines captured on a Lunar Lake laptop). */
import { describe, expect, it } from 'vitest'
import { parseNativeBackend } from '../runtime-backends'
import { acceleratorForEngine } from '../../shared/engine-accelerator'
import { parseIntelNpuDriver } from '../intel-npu-driver'

const npuLog = [
  '0.00.874.237 I llama_prepare_model_devices: using device OPENVINO2 (GGML_OPENVINO_DEVICE=NPU (selected) - Intel(R) AI Boost (NPU 4000)) (unknown id) - 16384 MiB free',
  '0.01.157.972 I load_tensors: offloaded 17/17 layers to GPU',
  '0.01.157.977 I load_tensors:   CPU_Mapped model buffer size =   205.49 MiB',
  '0.01.157.978 I load_tensors:    OPENVINO2 model buffer size =   808.07 MiB',
  '0.09.739.753 I llama_kv_cache:  OPENVINO2 KV buffer size =  4096.00 MiB'
].join('\n')

describe('the OpenVINO build on the Intel NPU', () => {
  it('reports the NPU and the chip it ran on', () => {
    expect(parseNativeBackend(npuLog)).toEqual({
      backend: 'Intel NPU + CPU',
      device: 'Intel(R) AI Boost (NPU 4000)'
    })
  })

  it('is the Intel NPU accelerator on Windows', () => {
    expect(
      acceleratorForEngine({
        platform: 'win32',
        serverPath: 'C:\\Program Files\\Off Grid AI\\resources\\bin\\llama-openvino\\llama-server.exe'
      })
    ).toBe('Intel NPU')
  })

  it('reads the NPU driver version Windows lists', () => {
    expect(parseIntelNpuDriver('\r\n32.0.100.5600\r\n')).toBe('32.0.100.5600')
    expect(parseIntelNpuDriver('')).toBeNull()
  })
})
