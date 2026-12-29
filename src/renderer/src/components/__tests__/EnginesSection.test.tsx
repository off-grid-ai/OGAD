// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { EnginesSection } from '../EnginesSection'
import type { EnginesReport } from '../../../../shared/engines-report'

/** This Linux box as GET /v1/engines reports it, Lemonade included. */
const report: EnginesReport = {
  object: 'engines',
  device_class: 'x86-dgpu',
  devices: [],
  runtimes: [
    {
      runtime: 'llama.cpp',
      types: ['chat'],
      formats: ['gguf'],
      devices: ['cuda', 'vulkan', 'cpu']
    },
    { runtime: 'lemonade', types: ['image'], formats: ['gguf'], devices: ['vulkan'] },
    { runtime: 'lemonade', types: ['stt', 'tts'], formats: ['onnx'], devices: [] }
  ],
  unavailable: [
    {
      runtime: 'lemonade',
      device: 'vulkan',
      types: ['chat'],
      reason: { code: 'lemonade-config', detail: 'Lemonade runs llamacpp on cuda' }
    },
    {
      runtime: 'lemonade',
      device: 'metal',
      types: ['chat'],
      reason: { code: 'lemonade-unsupported', detail: 'Requires macOS' }
    },
    { runtime: 'llama.cpp', device: 'cuda', types: ['chat'], reason: { code: 'probe-failed' } }
  ],
  plans: {}
} as unknown as EnginesReport

function show(platform: string): void {
  ;(window as unknown as { api: unknown }).api = { platform, engines: async () => report }
  render(<EnginesSection />)
}

afterEach(() => {
  cleanup()
  delete (window as unknown as { api?: unknown }).api
})

describe('Settings > Engines', () => {
  it('lists each engine with its jobs and chips, and leaves out an engine with no usable chip', async () => {
    show('linux')
    expect(await screen.findByText('CUDA, Vulkan, CPU')).toBeTruthy()
    expect(screen.getByText('Images')).toBeTruthy()
    expect(screen.queryByText('Speech to text, Voice')).toBeNull()
  })

  it('names the job a chip cannot do, so a runtime can refuse Vulkan for chat while it runs images on it', async () => {
    show('linux')
    expect(
      await screen.findByText(/Vulkan for Chat \(Lemonade\):\s*Lemonade runs llamacpp on cuda/)
    ).toBeTruthy()
  })

  it('says a GPU build that did not start failed, and hides chips this OS never has', async () => {
    show('linux')
    expect(
      await screen.findByText(/CUDA for Chat \(llama.cpp\):\s*The GPU build did not start/)
    ).toBeTruthy()
    expect(screen.queryByText(/Metal for Chat/)).toBeNull()
  })

  it('says one chip and reason once, with every job and engine it holds back', async () => {
    type Pair = EnginesReport['unavailable'][number]
    const needsPack = (runtime: string, types: Pair['types']): Pair => ({
      runtime,
      device: 'cuda',
      types,
      reason: { code: 'lemonade-config', detail: 'Download the NVIDIA pack to use it' }
    })
    ;(window as unknown as { api: unknown }).api = {
      platform: 'linux',
      engines: async () => ({
        ...report,
        unavailable: [
          needsPack('onnxruntime', ['embed', 'rerank']),
          needsPack('sd.cpp', ['image']),
          needsPack('whisper.cpp', ['stt'])
        ]
      })
    }
    render(<EnginesSection />)
    const line = await screen.findByText(
      /^CUDA for Search index, Search ranking, Images, Speech to text/
    )
    expect(line.textContent).toMatch(/ONNX Runtime, stable-diffusion.cpp, whisper.cpp/)
    expect(screen.getAllByText(/Download the NVIDIA pack/)).toHaveLength(1)
  })
})
