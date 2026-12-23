import { nativeImage } from 'electron'
import { SKETCH_PALETTE, type SketchPoint, type SketchStroke } from '../shared/sketch'
import { encodeWithin } from './agent-image'

/** Decoded unannotated base screenshot for a sketched region, so edits/undos never re-decode PNG. */
export interface CleanRegionShot {
  readonly dataUrl: string
  readonly bitmap: Buffer
  readonly width: number
  readonly height: number
  readonly scaleFactor: number
}

/**
 * Stroke radius in image pixels: thick enough to stay unmistakable after the agent model
 * downscales the screenshot, without obscuring nearby UI copy.
 */
export function sketchStrokeRadius(width: number, height: number): number {
  return Math.max(2, Math.min(8, Math.round(Math.min(width, height) * 0.012)))
}

/** Squared Euclidean distance from point (px, py) to segment (ax, ay)-(bx, by). */
function distSqToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  if (lenSq <= 1e-6) {
    const ex = px - ax
    const ey = py - ay
    return ex * ex + ey * ey
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
  const ex = px - (ax + t * dx)
  const ey = py - (ay + t * dy)
  return ex * ex + ey * ey
}

/**
 * Evaluates midpoint quadratic Bézier curves through `points` (matching the renderer's SVG/canvas
 * stroke smoothing) into pixel coordinates so rasterized screenshots have smooth curves too.
 */
export function smoothStrokeCoords(
  points: readonly SketchPoint[],
  width: number,
  height: number,
): { x: number; y: number }[] {
  const maxX = Math.max(1, width - 1)
  const maxY = Math.max(1, height - 1)
  const raw = points.map((pt) => ({ x: pt.x * maxX, y: pt.y * maxY }))
  if (raw.length <= 2) return raw
  const out: { x: number; y: number }[] = [raw[0]]
  let prev = raw[0]
  for (let i = 1; i < raw.length - 1; i++) {
    const ctrl = raw[i]
    const mid = { x: (ctrl.x + raw[i + 1].x) / 2, y: (ctrl.y + raw[i + 1].y) / 2 }
    const span =
      Math.hypot(ctrl.x - prev.x, ctrl.y - prev.y) + Math.hypot(mid.x - ctrl.x, mid.y - ctrl.y)
    const steps = Math.max(2, Math.min(8, Math.ceil(span / 8)))
    for (let s = 1; s <= steps; s++) {
      const t = s / steps
      const inv = 1 - t
      out.push({
        x: inv * inv * prev.x + 2 * inv * t * ctrl.x + t * t * mid.x,
        y: inv * inv * prev.y + 2 * inv * t * ctrl.y + t * t * mid.y,
      })
    }
    prev = mid
  }
  out.push(raw[raw.length - 1])
  return out
}

/**
 * Computes both halo and ink coverage for one stroke in a single segment pass over its tight
 * bounding box (avoiding `Math.sqrt` outside the 1.25px anti-aliased edge bands), then blends
 * halo under ink onto the premultiplied BGRA bitmap.
 */
function paintStrokeDualMask(
  pixels: Buffer,
  width: number,
  height: number,
  coords: readonly { x: number; y: number }[],
  inkRadius: number,
  haloRadius: number,
  rgb: readonly [number, number, number],
) {
  let minX = width
  let minY = height
  let maxX = 0
  let maxY = 0
  for (const pt of coords) {
    if (pt.x < minX) minX = pt.x
    if (pt.y < minY) minY = pt.y
    if (pt.x > maxX) maxX = pt.x
    if (pt.y > maxY) maxY = pt.y
  }
  const pad = Math.ceil(haloRadius + 1.5)
  const x0 = Math.max(0, Math.floor(minX) - pad)
  const y0 = Math.max(0, Math.floor(minY) - pad)
  const x1 = Math.min(width - 1, Math.ceil(maxX) + pad)
  const y1 = Math.min(height - 1, Math.ceil(maxY) + pad)
  if (x1 < x0 || y1 < y0) return

  const boxW = x1 - x0 + 1
  const boxH = y1 - y0 + 1
  const haloMask = new Uint8Array(boxW * boxH)
  const inkMask = new Uint8Array(boxW * boxH)
  const segCount = Math.max(1, coords.length - 1)

  const haloOuter = haloRadius + 0.75
  const haloInner = Math.max(0, haloRadius - 0.5)
  const haloOuterSq = haloOuter * haloOuter
  const haloInnerSq = haloInner * haloInner

  const inkOuter = inkRadius + 0.75
  const inkInner = Math.max(0, inkRadius - 0.5)
  const inkOuterSq = inkOuter * inkOuter
  const inkInnerSq = inkInner * inkInner

  for (let s = 0; s < segCount; s++) {
    const a = coords[s]
    const b = coords.length === 1 ? a : coords[s + 1]
    const sx0 = Math.max(x0, Math.floor(Math.min(a.x, b.x) - haloOuter))
    const sy0 = Math.max(y0, Math.floor(Math.min(a.y, b.y) - haloOuter))
    const sx1 = Math.min(x1, Math.ceil(Math.max(a.x, b.x) + haloOuter))
    const sy1 = Math.min(y1, Math.ceil(Math.max(a.y, b.y) + haloOuter))
    for (let y = sy0; y <= sy1; y++) {
      const py = y + 0.5
      const row = (y - y0) * boxW
      for (let x = sx0; x <= sx1; x++) {
        const dSq = distSqToSegment(x + 0.5, py, a.x, a.y, b.x, b.y)
        if (dSq >= haloOuterSq) continue
        const idx = row + (x - x0)
        let d = -1
        let haloCov = 255
        if (dSq > haloInnerSq) {
          d = Math.sqrt(dSq)
          haloCov = Math.round(((haloOuter - d) / 1.25) * 255)
        }
        if (haloCov > haloMask[idx]) haloMask[idx] = haloCov
        if (dSq < inkOuterSq) {
          const inkCov =
            dSq <= inkInnerSq
              ? 255
              : Math.round(((inkOuter - (d >= 0 ? d : Math.sqrt(dSq))) / 1.25) * 255)
          if (inkCov > inkMask[idx]) inkMask[idx] = inkCov
        }
      }
    }
  }

  const [inkR, inkG, inkB] = rgb
  for (let y = y0; y <= y1; y++) {
    const maskRow = (y - y0) * boxW
    const pixelRow = y * width * 4
    for (let x = x0; x <= x1; x++) {
      const idx = maskRow + (x - x0)
      const hCov = haloMask[idx]
      if (hCov === 0) continue
      const i = pixelRow + x * 4
      let dstB = pixels[i]
      let dstG = pixels[i + 1]
      let dstR = pixels[i + 2]
      let dstA = pixels[i + 3] / 255

      // 1. White contrast halo (premultiplied BGRA src-over)
      const haloA = (hCov / 255) * 0.78
      const invHalo = 1 - haloA
      dstB = 255 * haloA + dstB * invHalo
      dstG = 255 * haloA + dstG * invHalo
      dstR = 255 * haloA + dstR * invHalo
      dstA = haloA + dstA * invHalo

      // 2. Colored ink over halo
      const iCov = inkMask[idx]
      if (iCov > 0) {
        const inkA = (iCov / 255) * 0.98
        const invInk = 1 - inkA
        dstB = inkB * inkA + dstB * invInk
        dstG = inkG * inkA + dstG * invInk
        dstR = inkR * inkA + dstR * invInk
        dstA = inkA + dstA * invInk
      }

      pixels[i] = Math.min(255, Math.round(dstB))
      pixels[i + 1] = Math.min(255, Math.round(dstG))
      pixels[i + 2] = Math.min(255, Math.round(dstR))
      pixels[i + 3] = Math.min(255, Math.round(dstA * 255))
    }
  }
}

/**
 * Draws anti-aliased freehand strokes (with a subtle white contrast halo so every ink color
 * reads cleanly on dark and light pages) onto a premultiplied BGRA bitmap in place.
 */
export function drawSketchOnBitmap(
  pixels: Buffer,
  width: number,
  height: number,
  strokes: readonly SketchStroke[],
): void {
  if (width <= 0 || height <= 0 || strokes.length === 0) return
  if (pixels.length < width * height * 4) return
  const inkRadius = sketchStrokeRadius(width, height)
  const haloRadius = inkRadius + Math.max(1.25, inkRadius * 0.4)
  for (const stroke of strokes) {
    if (stroke.points.length === 0) continue
    const coords = smoothStrokeCoords(stroke.points, width, height)
    paintStrokeDualMask(
      pixels,
      width,
      height,
      coords,
      inkRadius,
      haloRadius,
      SKETCH_PALETTE[stroke.color].rgb,
    )
  }
}

/** Decodes a region's clean data URL once into a reusable BGRA bitmap snapshot. */
export function decodeCleanRegionShot(dataUrl: string): CleanRegionShot | null {
  const image = nativeImage.createFromDataURL(dataUrl)
  if (image.isEmpty()) return null
  const size = image.getSize()
  if (size.width <= 0 || size.height <= 0) return null
  const bitmap = Buffer.from(image.toBitmap())
  const scaleFactor = Math.round(Math.sqrt(bitmap.length / 4 / (size.width * size.height))) || 1
  return {
    dataUrl,
    bitmap,
    width: size.width * scaleFactor,
    height: size.height * scaleFactor,
    scaleFactor,
  }
}

/** Composites normalized sketch strokes onto a cached clean bitmap without re-decoding PNG. */
export function compositeCachedShot(
  clean: CleanRegionShot,
  strokes: readonly SketchStroke[],
): string {
  if (strokes.length === 0) return clean.dataUrl
  const bitmap = Buffer.from(clean.bitmap)
  drawSketchOnBitmap(bitmap, clean.width, clean.height, strokes)
  const composited = nativeImage.createFromBitmap(bitmap, {
    width: clean.width,
    height: clean.height,
    scaleFactor: clean.scaleFactor,
  })
  const encoded = encodeWithin(composited, { png: true })
  return `data:${encoded.mimeType};base64,${encoded.data.toString('base64')}`
}

/**
 * Composites normalized sketch strokes onto a region's base PNG/JPEG data URL, returning a new
 * agent-sized data URL. Returns `dataUrl` unchanged if `strokes` is empty or decoding fails.
 */
export function compositeSketchOnDataUrl(
  dataUrl: string,
  strokes: readonly SketchStroke[],
): string {
  if (strokes.length === 0) return dataUrl
  const clean = decodeCleanRegionShot(dataUrl)
  return clean ? compositeCachedShot(clean, strokes) : dataUrl
}
