import type { NativeImage } from 'electron'
import { BackgroundWorker } from './background-worker'
import type { PngRequest } from './png-worker'

/** A tall frame's 12 million pixels take under 2 s, and the largest export has 64 million. */
const ENCODE_TIMEOUT_MS = 60_000
/** A thread that fails this many times in a row isn't asked again: each may take the full wait. */
const MAX_FAILURES = 2

type PngThread = Pick<BackgroundWorker<PngRequest, Uint8Array | null>, 'run'>

export const pngThread = (script: URL, timeoutMs: number) =>
  new BackgroundWorker<PngRequest, Uint8Array | null>(
    script,
    timeoutMs,
    undefined,
    undefined,
    undefined,
    ({ bitmap }) => [bitmap.buffer as ArrayBuffer],
  )

/**
 * `image.toPNG()` with the same pixels, but made on another thread: that one holds up the whole
 * app, for over a second when a frame is tall. What the thread can't do (a see-through image,
 * an error) is done here after all. One at a time, as each has a copy of its pixels.
 */
export function pngMaker(thread: PngThread): (image: NativeImage) => Promise<Buffer> {
  let failures = 0
  let last: Promise<unknown> = Promise.resolve()
  const encode = async (image: NativeImage) => {
    const { width, height } = image.getSize()
    if (failures < MAX_FAILURES) {
      try {
        const bitmap = image.toBitmap()
        if (bitmap.length && bitmap.length === width * height * 4) {
          const png = await thread.run({ bitmap, width, height })
          failures = 0
          if (png) return Buffer.from(png.buffer, png.byteOffset, png.byteLength)
        }
      } catch (error) {
        failures++
        console.warn('[gui] making a PNG on its own thread failed', error)
      }
    }
    return image.toPNG()
  }
  return (image) => {
    const png = last.then(() => encode(image))
    last = png.catch(() => undefined)
    return png
  }
}

export const pngOf = pngMaker(
  pngThread(
    new URL(
      import.meta.url.endsWith('.ts') ? './png-worker.ts' : './png-worker.js',
      import.meta.url,
    ),
    ENCODE_TIMEOUT_MS,
  ),
)
