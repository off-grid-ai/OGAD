import { describe, it, expect } from 'vitest'
import { isQuantizedModel, isQwenImage21Model, isZImageModel } from '@offgrid/models'

describe('isZImageModel', () => {
  it('matches z-image, z_image and zimage spellings', () => {
    expect(isZImageModel('Z-Image-Turbo.gguf')).toBe(true)
    expect(isZImageModel('z_image_turbo.gguf')).toBe(true)
    expect(isZImageModel('zimage.gguf')).toBe(true)
  })
  it('false for an unrelated checkpoint', () => {
    expect(isZImageModel('dreamshaper-xl.gguf')).toBe(false)
  })
})

describe('isQwenImage21Model', () => {
  it('matches the upstream GGUF filename spellings', () => {
    expect(isQwenImage21Model('qwen_image_2.1-Q4_K.gguf')).toBe(true)
    expect(isQwenImage21Model('Qwen-Image-2-1-Q8_0.gguf')).toBe(true)
  })
  it('does not match the earlier Qwen-Image family', () => {
    expect(isQwenImage21Model('qwen-image-Q4_K.gguf')).toBe(false)
  })
})

describe('isQuantizedModel', () => {
  it('true for q8_0 / Q4_K quant markers with each separator', () => {
    expect(isQuantizedModel('animagine-xl-Q8_0.gguf')).toBe(true)
    expect(isQuantizedModel('model.q4_k.gguf')).toBe(true)
    expect(isQuantizedModel('model_q5.gguf')).toBe(true)
  })
  it('false for a full-precision (f16) checkpoint', () => {
    expect(isQuantizedModel('sdxl-base-f16.safetensors')).toBe(false)
  })
  it('false when a q is not followed by a digit (edge)', () => {
    expect(isQuantizedModel('quality-model.gguf')).toBe(false)
  })
})
