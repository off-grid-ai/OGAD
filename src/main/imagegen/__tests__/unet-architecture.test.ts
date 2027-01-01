import { describe, it, expect } from 'vitest'
import { unetArchitecture, unetOnlyErrorMessage, usesSdxlCompanions } from '../unet-architecture'

const QWEN_FILE = 'qwen-image-edit-2511-Q4_K_M.gguf'

describe('unetArchitecture', () => {
  it('Qwen-Image from the GGUF architecture key', () => {
    expect(unetArchitecture('qwen_image', 'model.gguf')).toEqual({
      kind: 'other',
      label: 'Qwen-Image'
    })
  })
  it('Qwen-Image Edit from the file name when the header has no architecture', () => {
    expect(unetArchitecture(null, QWEN_FILE)).toEqual({ kind: 'other', label: 'Qwen-Image' })
  })
  it('SDXL from the architecture key', () => {
    expect(unetArchitecture('SDXL', 'animagine-xl-Q8_0.gguf')).toEqual({ kind: 'sdxl' })
  })
  it('names other known diffusion architectures', () => {
    expect(unetArchitecture('flux', 'x.gguf')).toEqual({ kind: 'other', label: 'FLUX' })
    expect(unetArchitecture('sd1', 'x.gguf')).toEqual({
      kind: 'other',
      label: 'Stable Diffusion 1.x'
    })
  })
  it('unknown when neither the header nor the name says (no guessing)', () => {
    expect(unetArchitecture(null, 'illustrious-xl-Q4_K.gguf')).toEqual({ kind: 'unknown' })
    expect(unetArchitecture('mystery', 'x.gguf')).toEqual({ kind: 'unknown' })
    expect(unetArchitecture('constructor', 'x.gguf')).toEqual({ kind: 'unknown' })
  })
})

describe('usesSdxlCompanions', () => {
  it('only SDXL and unidentified UNETs are completed with SDXL CLIP-L/CLIP-G/VAE', () => {
    expect(usesSdxlCompanions({ kind: 'sdxl' })).toBe(true)
    expect(usesSdxlCompanions({ kind: 'unknown' })).toBe(true)
    expect(usesSdxlCompanions({ kind: 'other', label: 'Qwen-Image' })).toBe(false)
  })
})

describe('unetOnlyErrorMessage', () => {
  it('Qwen-Image Edit: says plainly it is not supported and never mentions SDXL CLIP', () => {
    const msg = unetOnlyErrorMessage(QWEN_FILE, unetArchitecture('qwen_image', QWEN_FILE), [])
    expect(msg).toContain(`"${QWEN_FILE}" is a UNET-only model`)
    expect(msg).toContain("It's a Qwen-Image model")
    expect(msg).toContain("isn't supported")
    // The Qwen-Image build the app does run is named, so the message never reads as "no Qwen at all".
    expect(msg).toContain('Qwen-Image 2.1')
    expect(msg).not.toMatch(/SDXL CLIP|CLIP-L|CLIP-G/)
  })
  it('SDXL: names the SDXL companions that are missing', () => {
    const msg = unetOnlyErrorMessage('animagine-xl-Q8_0.gguf', { kind: 'sdxl' }, [])
    expect(msg).toContain("(it needs SDXL CLIP-L, CLIP-G and a VAE, which aren't installed)")
  })
  it('unknown: says only an SDXL model can be completed, without claiming this one is SDXL', () => {
    const msg = unetOnlyErrorMessage('x.gguf', { kind: 'unknown' }, [])
    expect(msg).toContain('can only complete an SDXL model')
    expect(msg).not.toContain('it needs SDXL')
  })
  it('lists up to four installed complete models, else suggests a download', () => {
    const usable = ['a.gguf', 'b.gguf', 'c.gguf', 'd.gguf', 'e.gguf']
    expect(unetOnlyErrorMessage('x.gguf', { kind: 'sdxl' }, usable)).toMatch(
      /Pick a complete model instead: a\.gguf, b\.gguf, c\.gguf, d\.gguf\.$/
    )
    expect(unetOnlyErrorMessage('x.gguf', { kind: 'sdxl' }, [])).toMatch(
      /Download a complete checkpoint \(e\.g\. SDXL-Lightning\) or Z-Image\.$/
    )
  })
})
