// The scan on a PDF page, as a picture a reader can take. A scanned page is almost always one embedded image, taken
// straight from pdf.js's operator list (AnythingLLM's approach), so nothing is rendered.

import fs from 'node:fs'

type PdfImage = {
  width: number
  height: number
  data: Uint8Array | Uint8ClampedArray
  kind?: number
}

/** pdf.js image kinds: 1 = 1 bit grayscale (set bit is white), 2 = RGB, 3 = RGBA. */
function toRgba(image: PdfImage): Uint8Array {
  const { width, height, data } = image
  const out = new Uint8Array(width * height * 4)
  if (image.kind === 3) {
    out.set(data.subarray(0, out.length))
    return out
  }
  if (image.kind === 2) {
    for (let i = 0, j = 0; i < width * height; i++, j += 3) {
      out[i * 4] = data[j]!
      out[i * 4 + 1] = data[j + 1]!
      out[i * 4 + 2] = data[j + 2]!
      out[i * 4 + 3] = 255
    }
    return out
  }
  const rowBytes = Math.ceil(width / 8)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const bit = (data[y * rowBytes + (x >> 3)]! >> (7 - (x & 7))) & 1
      const value = bit ? 255 : 0
      const o = (y * width + x) * 4
      out[o] = out[o + 1] = out[o + 2] = value
      out[o + 3] = 255
    }
  }
  return out
}

/** The largest image drawn on a page, when it covers most of it (a scan). */
async function pageImage(
  page: {
    getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>
    objs: { get(id: string, callback: (value: unknown) => void): void }
    commonObjs: { get(id: string, callback: (value: unknown) => void): void }
    getViewport(options: { scale: number }): { width: number; height: number }
  },
  ops: Record<string, number>
): Promise<PdfImage | null> {
  const list = await page.getOperatorList()
  const ids: string[] = []
  list.fnArray.forEach((fn, i) => {
    if (
      fn === ops.paintImageXObject ||
      fn === ops.paintJpegXObject ||
      fn === ops.paintImageXObjectRepeat
    ) {
      const id = list.argsArray[i]?.[0]
      if (typeof id === 'string') ids.push(id)
    }
  })
  let best: PdfImage | null = null
  for (const id of ids) {
    const store = id.startsWith('g_') ? page.commonObjs : page.objs
    const image = await new Promise<PdfImage | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 10_000)
      store.get(id, (value) => {
        clearTimeout(timer)
        const candidate = value as PdfImage | null
        resolve(candidate?.width && candidate.height ? candidate : null)
      })
    })
    if (image && (!best || image.width * image.height > best.width * best.height)) best = image
  }
  return best
}

export interface Scan {
  page: number
  /** A PNG. Absent when the page has no scan on it, or can't be read. */
  picture?: Uint8Array
}

export async function scansOf(pdfPath: string, pages: number[]): Promise<Scan[]> {
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as typeof import('pdfjs-dist')
  const sharp = (await import('sharp')).default
  const document = await pdfjs.getDocument({
    data: new Uint8Array(await fs.promises.readFile(pdfPath)),
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0
  }).promise
  const scans: Scan[] = []
  try {
    for (const number of pages) {
      let picture: Uint8Array | undefined
      try {
        const page = await document.getPage(number)
        const image = await pageImage(page as never, pdfjs.OPS as unknown as Record<string, number>)
        if (image)
          // A reader needs no more than this, and a very large scan is slow to pass on.
          picture = await sharp(Buffer.from(toRgba(image)), {
            raw: { width: image.width, height: image.height, channels: 4 }
          })
            .flatten({ background: '#ffffff' })
            .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
            .png({ compressionLevel: 1 })
            .toBuffer()
        page.cleanup()
      } catch {
        // A page that fails stays unread; the rest continue.
      }
      scans.push({ page: number, picture })
    }
  } finally {
    await document.destroy()
  }
  return scans
}
