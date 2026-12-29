// Which ggml tensor types a GGUF uses, read from its header, so a model made for another engine
// is named as such when it is added instead of failing on load as "corrupt". The tensor-info table
// sits after the key/value block (tokenizer arrays included, several MB), so the file is walked
// through a small read window rather than a fixed prefix. Never throws; unreadable → null.

import type { GgufFs } from './gguf'

/** ggml types the bundled engine (off-grid-ai/llama.cpp b13741-ogai1, ggml/include/ggml.h) loads.
 *  4, 5, 31-33 and 36-38 were removed upstream; 142 (NVQ2) exists only in our fork. Update
 *  this with resources/engine-pins.json when the pinned engine gains a type. */
export const KNOWN_GGML_TYPES: ReadonlySet<number> = new Set([
  0, 1, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
  28, 29, 30, 34, 35, 39, 40, 41, 42, 43, 44, 142, 143
])

const SCALAR_BYTES: Record<number, number> = {
  0: 1,
  1: 1,
  7: 1,
  2: 2,
  3: 2,
  4: 4,
  5: 4,
  6: 4,
  10: 8,
  11: 8,
  12: 8
}
const STRING = 8
const ARRAY = 9
const WINDOW = 1 << 20

/** Forward-only reader over a file descriptor through a 1 MB window. */
class FileCursor {
  private buf = Buffer.alloc(0)
  private start = 0
  pos = 0
  constructor(
    private readonly fs: GgufFs,
    private readonly fd: number,
    private readonly size: number
  ) {}
  private ensure(n: number): void {
    if (this.pos + n > this.size) throw new Error('gguf: truncated')
    if (this.pos >= this.start && this.pos + n <= this.start + this.buf.length) return
    const length = Math.min(Math.max(n, WINDOW), this.size - this.pos)
    this.buf = Buffer.alloc(length)
    this.fs.readSync(this.fd, this.buf, 0, length, this.pos)
    this.start = this.pos
  }
  bytes(n: number): Buffer {
    this.ensure(n)
    const at = this.pos - this.start
    this.pos += n
    return this.buf.subarray(at, at + n)
  }
  u32(): number {
    return this.bytes(4).readUInt32LE(0)
  }
  u64(): number {
    return Number(this.bytes(8).readBigUInt64LE(0))
  }
  skip(n: number): void {
    if (this.pos + n > this.size) throw new Error('gguf: truncated')
    this.pos += n
  }
  skipString(): void {
    this.skip(this.u64())
  }
}

function skipValue(c: FileCursor, type: number): void {
  if (type === STRING) return c.skipString()
  if (type === ARRAY) {
    const elem = c.u32()
    const len = c.u64()
    if (elem === STRING || elem === ARRAY) {
      for (let i = 0; i < len; i++) skipValue(c, elem)
      return
    }
    const size = SCALAR_BYTES[elem]
    if (size === undefined) throw new Error(`gguf: unknown array type ${elem}`)
    return c.skip(size * len)
  }
  const size = SCALAR_BYTES[type]
  if (size === undefined) throw new Error(`gguf: unknown value type ${type}`)
  c.skip(size)
}

/** The distinct tensor types a GGUF file uses, or null when its header cannot be read whole. */
export function readGgufTensorTypes(p: string, fs: GgufFs): number[] | null {
  let fd: number | null = null
  try {
    const size = fs.statSync(p).size
    fd = fs.openSync(p, 'r')
    const c = new FileCursor(fs, fd, size)
    if (c.bytes(4).toString('ascii') !== 'GGUF') return null
    if (c.u32() < 2) return null
    const tensorCount = c.u64()
    const kvCount = c.u64()
    for (let i = 0; i < kvCount; i++) {
      c.skipString()
      skipValue(c, c.u32())
    }
    const types = new Set<number>()
    for (let i = 0; i < tensorCount; i++) {
      c.skipString()
      const dims = c.u32()
      c.skip(8 * dims)
      types.add(c.u32())
      c.skip(8)
    }
    return [...types]
  } catch {
    return null
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

const cache = new Map<string, number | null>()

/** The first tensor type in a GGUF that the bundled engine cannot load, or null when every type
 *  is known (or the header cannot be read: a truncated file stays the "corrupt" case). Cached by
 *  path, size and modification time, so listing models reads each file once. */
export function unsupportedGgufTensorType(p: string, fs: GgufFs): number | null {
  let key: string
  try {
    const stat = fs.statSync(p)
    key = `${p}:${stat.size}:${stat.mtimeMs ?? 0}`
  } catch {
    return null
  }
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  const types = readGgufTensorTypes(p, fs)
  const unknown = types?.find((type) => !KNOWN_GGML_TYPES.has(type)) ?? null
  cache.set(key, unknown)
  return unknown
}
