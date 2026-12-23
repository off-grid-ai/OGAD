import { describe, expect, it } from 'vitest'
import { ranOnLabel } from '../ran-on-label'

describe('ranOnLabel (OGAI-E reply backend)', () => {
  it('names only what ran when it ran where planned', () => {
    expect(ranOnLabel('CUDA', 'cuda')).toBe('CUDA')
    expect(ranOnLabel('CPU', 'cpu')).toBe('CPU')
  })

  it('names the plan when the reply ran somewhere else', () => {
    expect(ranOnLabel('Vulkan', 'cuda')).toBe('Vulkan, planned CUDA')
    expect(ranOnLabel('CPU', 'vulkan')).toBe('CPU, planned Vulkan')
  })

  it('claims nothing extra without a plan or a backend', () => {
    expect(ranOnLabel(null, 'cuda')).toBeNull()
    expect(ranOnLabel('Metal', undefined)).toBe('Metal')
  })
})
