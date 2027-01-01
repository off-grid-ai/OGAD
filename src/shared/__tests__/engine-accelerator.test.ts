import { expect, it } from 'vitest'
import { gpuLayersHint } from '../engine-accelerator'

it('says the GPU layers setting does nothing on the processor, and names the chip elsewhere', () => {
  expect(gpuLayersHint('CPU')).toContain('setting changes nothing')
  expect(gpuLayersHint('CUDA')).toContain('on the GPU (CUDA)')
  expect(gpuLayersHint(null)).not.toContain('(')
})
