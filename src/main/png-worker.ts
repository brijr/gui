import { parentPort } from 'node:worker_threads'
import { crc32, createDeflate } from 'node:zlib'

/** An image's pixels, as Electron's `toBitmap` gives them. */
export interface PngRequest {
  /** Blue, green, red and alpha of each pixel, the rows without gaps. Its memory is used up. */
  bitmap: Uint8Array
  width: number
  height: number
}

/** zlib squeezes a piece this long, on a thread of its own, as the next one is prepared here. */
const PIECE_BYTES = 1024 * 1024
/** The filter that takes a row's difference to the row above */
const UP = 2
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function chunk(type: string, data: Uint8Array[]): Uint8Array[] {
  const size = Buffer.alloc(4)
  size.writeUInt32BE(data.reduce((sum, part) => sum + part.length, 0))
  const body = [Buffer.from(type, 'latin1'), ...data]
  const check = Buffer.alloc(4)
  check.writeUInt32BE(body.reduce((sum, part) => crc32(part, sum), 0))
  return [size, ...body, check]
}

/**
 * The PNG of an opaque image, or null when any of it is see-through. Each row takes the filter
 * that leaves the smallest differences and zlib its usual level, as in Chromium's own encoder,
 * so files are about as large.
 */
export async function encodePng({ bitmap, width, height }: PngRequest): Promise<Buffer | null> {
  for (let i = 3; i < bitmap.length; i += 4) if (bitmap[i] !== 255) return null
  const zlib = createDeflate({ level: 6 })
  const squeezed: Buffer[] = []
  const ended = new Promise<void>((resolve, reject) => {
    zlib.on('data', (data: Buffer) => squeezed.push(data))
    zlib.on('end', resolve)
    zlib.on('error', reject)
  })
  const row = width * 3
  const line = () => new Int8Array(row)
  const none = line()
  const sub = line()
  const up = line()
  const average = line()
  const paeth = line()
  const filters = [none, sub, up, average, paeth]
  // Three zeros before each row: the pixel left of its first.
  let current = new Uint8Array(row + 3)
  let above = new Uint8Array(row + 3)
  // A filtered row is no longer than its pixels, so it's put where those already read were.
  let end = 0
  let sent = 0
  const pixelsOf = (y: number) => bitmap.subarray(y * width * 4, (y + 1) * width * 4)
  let nextIsSame = false
  for (let y = 0; y < height; y++) {
    const same = nextIsSame
    // Asked now, before this row's place is written to.
    nextIsSame = Buffer.compare(pixelsOf(y), pixelsOf(y + 1)) === 0
    if (same) {
      // As the row above it, which is most of a plain page: no difference to that one at all.
      bitmap[end] = UP
      bitmap.fill(0, end + 1, end + 1 + row)
    } else {
      for (let i = 3, pixel = y * width * 4; i < row + 3; i += 3, pixel += 4) {
        current[i] = bitmap[pixel + 2]
        current[i + 1] = bitmap[pixel + 1]
        current[i + 2] = bitmap[pixel]
      }
      let [s0, s1, s2, s3, s4] = [0, 0, 0, 0, 0]
      for (let i = 0; i < row; i++) {
        const x = current[i + 3]
        const a = current[i]
        const b = above[i + 3]
        const c = above[i]
        const toA = Math.abs(b - c)
        const toB = Math.abs(a - c)
        const toC = Math.abs(a + b - 2 * c)
        const nearest = toA <= toB && toA <= toC ? a : toB <= toC ? b : c
        // Written to signed bytes and read back, a difference is its shortest way around.
        none[i] = x
        sub[i] = x - a
        up[i] = x - b
        average[i] = x - ((a + b) >> 1)
        paeth[i] = x - nearest
        s0 += Math.abs(none[i])
        s1 += Math.abs(sub[i])
        s2 += Math.abs(up[i])
        s3 += Math.abs(average[i])
        s4 += Math.abs(paeth[i])
      }
      const best = [s0, s1, s2, s3, s4].indexOf(Math.min(s0, s1, s2, s3, s4))
      bitmap[end] = best
      bitmap.set(filters[best], end + 1)
      ;[current, above] = [above, current]
    }
    end += row + 1
    if (end - sent >= PIECE_BYTES || y === height - 1) {
      zlib.write(bitmap.subarray(sent, end))
      sent = end
      // What zlib finished is taken in, and it starts on the next piece.
      await new Promise(setImmediate)
    }
  }
  zlib.end()
  await ended
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bits for each color
  header[9] = 2 // red, green, blue
  return Buffer.concat([
    SIGNATURE,
    ...chunk('IHDR', [header]),
    ...chunk('IDAT', squeezed),
    ...chunk('IEND', []),
  ])
}

parentPort?.on('message', (request: PngRequest) => {
  encodePng(request).then(
    (result) => parentPort?.postMessage({ result }),
    (error: unknown) => parentPort?.postMessage({ error: String(error) || 'No PNG' }),
  )
})
