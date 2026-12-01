// Which diffusion architecture a UNET-only (diffusion-model-only) GGUF is, and
// what to tell the user when it can't generate on its own. Pure — no fs. The I/O
// shell (imagegen.ts) reads the head of the file and passes the bytes in.
//
// The app completes a UNET-only model only for SDXL (SDXL CLIP-L + CLIP-G + VAE).
// Any other architecture needs different companions the app can't load, so the
// message must say so instead of sending people looking for SDXL files.

/** A UNET-only GGUF's architecture, as far as the app can tell. */
export type UnetArchitecture =
  { kind: 'sdxl' } | { kind: 'other'; label: string } | { kind: 'unknown' }

// `general.architecture` values written by the ComfyUI-GGUF converter for
// diffusion models (its loader's IMG_ARCH_LIST), with a readable name.
const ARCH_LABELS: Record<string, string> = {
  sd1: 'Stable Diffusion 1.x',
  sd3: 'Stable Diffusion 3',
  flux: 'FLUX',
  aura: 'AuraFlow',
  hidream: 'HiDream',
  cosmos: 'Cosmos',
  ltxv: 'LTX-Video',
  hyvid: 'HunyuanVideo',
  wan: 'Wan',
  lumina2: 'Lumina 2',
  qwen_image: 'Qwen-Image'
}

const GGUF_STRING = 8
const GGUF_ARRAY = 9
// Byte size of each fixed-width GGUF value type (uint8 … float64, bool = 7).
const GGUF_FIXED_SIZE: Record<number, number> = {
  0: 1,
  1: 1,
  2: 2,
  3: 2,
  4: 4,
  5: 4,
  6: 4,
  7: 1,
  10: 8,
  11: 8,
  12: 8
}

/**
 * The `general.architecture` string from the head of a GGUF file, or null when
 * the bytes aren't a GGUF, the key is absent, or the buffer ends before it.
 */
export function ggufArchitecture(buf: Buffer): string | null {
  try {
    if (buf.length < 24 || buf.toString('latin1', 0, 4) !== 'GGUF') return null
    const version = buf.readUInt32LE(4)
    if (version < 2) return null // v1 used 32-bit counts; not worth supporting
    const kvCount = Number(buf.readBigUInt64LE(16))
    let off = 24
    const readString = (): string => {
      const len = Number(buf.readBigUInt64LE(off))
      off += 8
      if (off + len > buf.length) throw new RangeError('truncated')
      const s = buf.toString('utf8', off, off + len)
      off += len
      return s
    }
    const skipValue = (type: number): void => {
      if (type === GGUF_STRING) {
        readString()
      } else if (type === GGUF_ARRAY) {
        const itemType = buf.readUInt32LE(off)
        const count = Number(buf.readBigUInt64LE(off + 4))
        off += 12
        if (GGUF_FIXED_SIZE[itemType] !== undefined) off += count * GGUF_FIXED_SIZE[itemType]
        else for (let i = 0; i < count; i++) skipValue(itemType)
      } else if (GGUF_FIXED_SIZE[type] !== undefined) {
        off += GGUF_FIXED_SIZE[type]
      } else {
        throw new RangeError(`unknown GGUF type ${type}`)
      }
    }
    for (let i = 0; i < kvCount; i++) {
      const key = readString()
      const type = buf.readUInt32LE(off)
      off += 4
      if (key === 'general.architecture' && type === GGUF_STRING) return readString()
      skipValue(type)
    }
    return null
  } catch {
    return null
  }
}

/**
 * Classify a UNET-only model from its GGUF `general.architecture` (preferred) or,
 * when that's missing, its file name. Unrecognised → unknown, never a guess.
 */
export function unetArchitecture(arch: string | null, fileName: string): UnetArchitecture {
  const a = arch?.trim().toLowerCase()
  if (a === 'sdxl') return { kind: 'sdxl' }
  const label = a && Object.hasOwn(ARCH_LABELS, a) ? ARCH_LABELS[a] : undefined
  if (label) return { kind: 'other', label }
  if (/qwen[-_]?image/i.test(fileName)) return { kind: 'other', label: 'Qwen-Image' }
  return { kind: 'unknown' }
}

/** Whether the app's SDXL companions (CLIP-L, CLIP-G, VAE) can complete this model. */
export function usesSdxlCompanions(a: UnetArchitecture): boolean {
  return a.kind !== 'other'
}

/**
 * The error for a UNET-only model that can't generate: names what's actually
 * missing for SDXL, says plainly that other architectures aren't supported, and
 * points at complete models that are installed (or one to download).
 */
export function unetOnlyErrorMessage(
  base: string,
  a: UnetArchitecture,
  usableModels: string[]
): string {
  const lead = `"${base}" is a UNET-only model — it has no built-in text encoder or VAE, so it can't generate on its own`
  const reason =
    a.kind === 'other' && a.label === ARCH_LABELS.qwen_image
      ? // Qwen-Image 2.1 runs from its own pack (an earlier path); other Qwen-Image builds don't.
        `. It's a Qwen-Image model, and this build of it isn't supported: the app runs Qwen-Image 2.1 only (download it from Models), not Qwen-Image Edit or the original Qwen-Image. `
      : a.kind === 'other'
        ? `. It's a ${a.label} model, and this app can't load a ${a.label} model from separate parts, so it isn't supported. `
        : a.kind === 'sdxl'
          ? ` (it needs SDXL CLIP-L, CLIP-G and a VAE, which aren't installed). `
          : ` (this app can only complete an SDXL model this way, with SDXL CLIP-L, CLIP-G and a VAE, which aren't installed). `
  const next = usableModels.length
    ? `Pick a complete model instead: ${usableModels.slice(0, 4).join(', ')}.`
    : `Download a complete checkpoint (e.g. SDXL-Lightning) or Z-Image.`
  return lead + reason + next
}
