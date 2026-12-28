import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readGgufTensorTypes, unsupportedGgufTensorType } from '../gguf-tensor-types'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-tensor-types-'))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
const u64 = (n: number): Buffer => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
const str = (s: string): Buffer => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])

/** A real GGUF v3 header: an architecture string, a tokenizer string array large enough to cross
 *  the reader's 1 MB window, then the tensor-info table with the given types. */
function gguf(types: number[], tokens = 120_000): Buffer {
  const vocab = Array.from({ length: tokens }, (_, i) => str(`token-${i}`))
  const kv = [
    Buffer.concat([str('general.architecture'), u32(8), str('llama')]),
    Buffer.concat([str('llama.context_length'), u32(4), u32(4096)]),
    Buffer.concat([str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(tokens), ...vocab])
  ]
  const tensors = types.map((type, i) =>
    Buffer.concat([str(`blk.${i}.weight`), u32(2), u64(4096), u64(4096), u32(type), u64(i * 64)])
  )
  return Buffer.concat([
    Buffer.from('GGUF'),
    u32(3),
    u64(types.length),
    u64(kv.length),
    ...kv,
    ...tensors,
    Buffer.alloc(64)
  ])
}

function write(name: string, bytes: Buffer): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, bytes)
  return file
}

describe('GGUF tensor types', () => {
  it('reads every tensor type past a multi-megabyte tokenizer', () => {
    const file = write('known.gguf', gguf([12, 14, 0, 12]))
    expect(fs.statSync(file).size).toBeGreaterThan(1 << 20)
    expect(readGgufTensorTypes(file, fs)?.sort()).toEqual([0, 12, 14])
    expect(unsupportedGgufTensorType(file, fs)).toBeNull()
  })

  it('names a type the bundled engine does not know (one past its type count)', () => {
    expect(unsupportedGgufTensorType(write('future.gguf', gguf([12, 144])), fs)).toBe(144)
    // The fork's NVQ2 and ternary types, and upstream's F8_E5M2, the bundled engine does carry.
    expect(unsupportedGgufTensorType(write('fork.gguf', gguf([44, 142, 143])), fs)).toBeNull()
  })

  it('leaves a truncated file to the corrupt check', () => {
    const whole = gguf([142])
    const file = write('cut.gguf', whole.subarray(0, whole.length - 200))
    expect(readGgufTensorTypes(file, fs)).toBeNull()
    expect(unsupportedGgufTensorType(file, fs)).toBeNull()
  })
})
