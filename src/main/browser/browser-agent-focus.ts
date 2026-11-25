import { nativeImage } from 'electron'

/**
 * The screenshot zoomed to the part of the page the model is reading. With the ranked page view the
 * request's AX block holds only the lines that matter for the current step; the elements those lines
 * name are found on the page, and the image is cut to the box around them. The vision model then
 * reads that area at full resolution instead of the whole view squeezed into a few hundred tokens.
 * No box (nothing found, or the box covers most of the view): the image as it was.
 */

type Evaluate = (fn: string) => Promise<unknown>

const AX_NAME = /^\s*- '?[a-z]+ "([^"]{2,80})"[^\n]*\[ref=/
/** Room around the box, so a label beside a field stays in. */
const PAD = 96
/** A box narrower or shorter than this is grown to it: a single button alone says too little. */
const MIN_W = 900
const MIN_H = 560
/** A box this large of the view is no zoom: send the view as it is. */
const MAX_SHARE = 0.7

/** The names the request's AX lines show (link, button, field labels...), in order. */
export function focusNames(request: string): string[] {
  const at = request.indexOf('\nAX:\n')
  if (at < 0) return []
  const names: string[] = []
  for (const line of request.slice(at + 5).split('\n')) {
    const name = AX_NAME.exec(line)?.[1]?.trim()
    if (name && !names.includes(name)) names.push(name)
  }
  return names.slice(0, 40)
}

/** Runs in the page: the viewport box around the elements whose accessible text is one of names. */
const FIND = `(names) => {
  const want = names.map((n) => n.toLowerCase().replace(/\\s+/g, ' ').trim())
  const vw = window.innerWidth, vh = window.innerHeight
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, hits = 0, seen = 0
  const sel = 'a,button,input,select,textarea,label,summary,option,[role],[aria-label],[placeholder],[title],h1,h2,h3,h4,th,td,li'
  for (const el of document.querySelectorAll(sel)) {
    // textContent, not innerText: innerText lays the page out once per element, and on a page of
    // thousands of rows that froze the page for minutes (25 Nov). Large containers are skipped.
    if (el.childElementCount > 6) continue
    const raw = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') ||
      el.textContent || el.value || ''
    if (!raw || raw.length > 240) continue
    const text = raw.toLowerCase().replace(/\\s+/g, ' ').trim()
    if (!text || text.length > 120 || !want.includes(text)) continue
    if (++seen > 4000) break
    const r = el.getBoundingClientRect()
    if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue
    x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top); x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom); hits++
  }
  return JSON.stringify(hits ? { x0, y0, x1, y1, vw, vh, hits } : null)
}`

export async function focusImage(request: string, image: Buffer, evaluate: Evaluate): Promise<Buffer> {
  const names = focusNames(request)
  if (names.length === 0) return image
  const raw = await evaluate(`() => (${FIND})(${JSON.stringify(names)})`).catch(() => null)
  const box = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
    x0: number; y0: number; x1: number; y1: number; vw: number; vh: number
  } | null
  if (!box) return image
  // Electron's own image code: sharp next to the ranker's ONNX threads hung the app (25 Nov).
  const picture = nativeImage.createFromBuffer(image)
  const { width: iw, height: ih } = picture.getSize()
  if (!iw || !ih || !box.vw || !box.vh) return image
  const sx = iw / box.vw
  const sy = ih / box.vh
  let left = (box.x0 - PAD) * sx
  let top = (box.y0 - PAD) * sy
  let right = (box.x1 + PAD) * sx
  let bottom = (box.y1 + PAD) * sy
  const grow = (lo: number, hi: number, min: number, max: number): [number, number] => {
    if (hi - lo >= min) return [Math.max(0, lo), Math.min(max, hi)]
    const mid = (lo + hi) / 2
    let a = mid - min / 2
    let b = mid + min / 2
    if (a < 0) [a, b] = [0, Math.min(max, min)]
    if (b > max) [a, b] = [Math.max(0, max - min), max]
    return [a, b]
  }
  ;[left, right] = grow(left, right, MIN_W * sx, iw)
  ;[top, bottom] = grow(top, bottom, MIN_H * sy, ih)
  const width = Math.round(right - left)
  const height = Math.round(bottom - top)
  if (width * height > MAX_SHARE * iw * ih) return image
  return picture.crop({ x: Math.round(left), y: Math.round(top), width, height }).toJPEG(80)
}
