import { describe, it, expect } from 'vitest'
import {
  ggufArchitecture,
  unetArchitecture,
  unetOnlyErrorMessage,
  usesSdxlCompanions
} from '../unet-architecture'

// Minimal GGUF v3 header writer: magic, version, tensor count, KV count, then KVs.
type KV =
  | [key: string, 'str', value: string]
  | [key: string, 'u32', value: number]
  | [key: string, 'strarr', value: string[]]
  | [key: string, 'u8arr', value: number[]]

function ggufString(s: string): Buffer {
  const b = Buffer.from(s, 'utf8')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(b.length))
  return Buffer.concat([len, b])
}
function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
function u64(n: number): Buffer {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
function gguf(kvs: KV[], version = 3): Buffer {
  const parts = [Buffer.from('GGUF', 'latin1'), u32(version), u64(0), u64(kvs.length)]
  for (const [key, type, value] of kvs) {
    parts.push(ggufString(key))
    if (type === 'str') parts.push(u32(8), ggufString(value as string))
    else if (type === 'u32') parts.push(u32(4), u32(value as number))
    else if (type === 'strarr') {
      const items = value as string[]
      parts.push(u32(9), u32(8), u64(items.length), ...items.map(ggufString))
    } else {
      const items = value as number[]
      parts.push(u32(9), u32(0), u64(items.length), Buffer.from(items))
    }
  }
  return Buffer.concat(parts)
}

const QWEN_FILE = 'qwen-image-edit-2511-Q4_K_M.gguf'

describe('ggufArchitecture', () => {
  it('reads general.architecture when it is the first key', () => {
    expect(ggufArchitecture(gguf([['general.architecture', 'str', 'qwen_image']]))).toBe(
      'qwen_image'
    )
  })
  it('skips string, integer and array values before the key', () => {
    const buf = gguf([
      ['general.quantization_version', 'u32', 2],
      ['general.name', 'str', 'Some model'],
      ['tokenizer.tokens', 'strarr', ['a', 'bb', 'ccc']],
      ['scores', 'u8arr', [1, 2, 3, 4]],
      ['general.architecture', 'str', 'sdxl']
    ])
    expect(ggufArchitecture(buf)).toBe('sdxl')
  })
  it('null when the key is absent', () => {
    expect(ggufArchitecture(gguf([['general.name', 'str', 'x']]))).toBeNull()
  })
  it('null when the bytes are not a GGUF file', () => {
    expect(ggufArchitecture(Buffer.from('PK\u0003\u0004 this is a zip file, not gguf'))).toBeNull()
  })
  it('null for a GGUF v1 header (32-bit counts)', () => {
    expect(ggufArchitecture(gguf([['general.architecture', 'str', 'flux']], 1))).toBeNull()
  })
  it('null when the buffer ends before the key (truncated read)', () => {
    const buf = gguf([
      ['general.name', 'str', 'x'],
      ['general.architecture', 'str', 'qwen_image']
    ])
    expect(ggufArchitecture(buf.subarray(0, buf.length - 4))).toBeNull()
  })
})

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
