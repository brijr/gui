import { setTimeout as sleep } from 'node:timers/promises'
import { type NativeImage, nativeImage } from 'electron'

const MAX_WIDTH = 320
const MAX_HEIGHT = 240
/** A long strip (a heading, a nav bar) keeps at least this much of its short side, to read */
const MIN_SHORT_SIDE = 96
/** …within the pixels a 320 × 240 thumbnail has, at 2× */
const MAX_PIXELS = MAX_WIDTH * MAX_HEIGHT * 4
/** The longest side of a picture for the view over the window: a pick's has no more to give */
const LARGE_SIDE = 1200
/** Between the steps of a large picture, everything else that waits has its turn */
const STEP_PAUSE_MS = 16

type Source = string | { data: string; mimeType: string } | NativeImage

export interface LargePicture {
  /** A JPEG data URL */
  src: string
  size: { width: number; height: number }
}

function thumbnailScale(width: number, height: number) {
  const fit = Math.min(MAX_WIDTH / width, MAX_HEIGHT / height)
  const legible = MIN_SHORT_SIDE / Math.min(width, height)
  return Math.min(1, Math.max(fit, legible), Math.sqrt(MAX_PIXELS / (width * height)))
}

/** A small JPEG data URL for showing a change at a glance; null when the image can't be read. */
export function thumbnail(image: Source | null) {
  if (!image) return null
  const source = decoded(image)
  if (source.isEmpty()) return null
  const { width, height } = source.getSize()
  const scale = thumbnailScale(width, height)
  const small =
    scale < 1
      ? source.resize({
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
          quality: 'good',
        })
      : source
  // A copy of the screen has the display's own colors. Reading it back from a PNG gives the
  // web's, as the picture from before the change has; made small first, that takes no time.
  const drawn =
    typeof image === 'string' || 'data' in image
      ? small
      : nativeImage.createFromDataURL(small.toDataURL())
  return `data:image/jpeg;base64,${drawn.toJPEG(80).toString('base64')}`
}

/**
 * The same picture with the pixels the view over the window has room for, or null when its
 * thumbnail has as many. Made in short steps with pauses between: in one go it would hold up
 * every window as the agent finishes.
 */
export async function largePicture(image: Source | null): Promise<LargePicture | null> {
  if (!image) return null
  await sleep(STEP_PAUSE_MS)
  const source = decoded(image)
  if (source.isEmpty()) return null
  const { width, height } = source.getSize()
  const scale = Math.min(1, LARGE_SIDE / Math.max(width, height))
  if (scale <= thumbnailScale(width, height)) return null
  const size = {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
  const small = scale < 1 ? source.resize({ ...size, quality: 'good' }) : source
  await sleep(STEP_PAUSE_MS)
  // The web's colors, as in `thumbnail`: a bitmap read from an image has them.
  const pixels = small.toBitmap()
  await sleep(STEP_PAUSE_MS)
  const jpeg = nativeImage.createFromBitmap(pixels, size).toJPEG(80)
  return { src: `data:image/jpeg;base64,${jpeg.toString('base64')}`, size }
}

function decoded(image: Source) {
  if (typeof image === 'string') return nativeImage.createFromDataURL(image)
  if ('data' in image)
    return nativeImage.createFromDataURL(`data:${image.mimeType};base64,${image.data}`)
  return image
}

/**
 * The color just inside an image's top-left corner (past JPEG fringing): for a crop with a
 * margin, the page around the element. As CSS, or null when the image can't be read.
 */
export function cornerColor(dataUrl: string) {
  const image = nativeImage.createFromDataURL(dataUrl)
  if (image.isEmpty()) return null
  const { width, height } = image.getSize()
  const x = Math.min(2, width - 1)
  const y = Math.min(2, height - 1)
  // BGRA, row after row.
  const pixels = image.toBitmap()
  const at = (y * width + x) * 4
  if (at + 2 >= pixels.length) return null
  return `rgb(${pixels[at + 2]} ${pixels[at + 1]} ${pixels[at]})`
}

/** Encoded thumbnail dimensions, saved with a turn to reserve its space before loading. */
export function thumbnailSize(dataUrl: string) {
  const image = nativeImage.createFromDataURL(dataUrl)
  return image.isEmpty() ? undefined : image.getSize()
}
