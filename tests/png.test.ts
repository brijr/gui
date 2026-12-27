import { describe, expect, test } from 'bun:test'
import { inflateSync } from 'node:zlib'
import type { NativeImage } from 'electron'
import { pngMaker, pngOf, pngThread } from '../src/main/png'
import { encodePng } from '../src/main/png-worker'

// Canvas exports: the PNG made on another thread has the picture's exact pixels, and whatever
// that thread can't do is made by Electron as before.

/** A PNG's size and its red, green and blue, each row's filter undone. */
function decode(png: Buffer) {
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const data: Buffer[] = []
  for (let at = 8; at < png.length; ) {
    const size = png.readUInt32BE(at)
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT')
      data.push(png.subarray(at + 8, at + 8 + size))
    at += 12 + size
  }
  const raw = inflateSync(Buffer.concat(data))
  const exact = raw.length === (width * 3 + 1) * height
  return { width, height, exact, ...unfilter(raw, width, height) }
}

/** The pixels of filtered rows, and the filter of each. */
function unfilter(raw: Buffer, width: number, height: number) {
  const row = width * 3
  const pixels = Buffer.alloc(row * height)
  const used: number[] = []
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)]
    used.push(filter)
    for (let i = 0; i < row; i++) {
      const a = i >= 3 ? pixels[y * row + i - 3] : 0
      const b = y ? pixels[(y - 1) * row + i] : 0
      const c = i >= 3 && y ? pixels[(y - 1) * row + i - 3] : 0
      const p = a + b - c
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      pixels[y * row + i] =
        raw[y * (row + 1) + 1 + i] + [0, a, b, Math.floor((a + b) / 2), paeth][filter]
    }
  }
  return { pixels, used }
}

type Paint = (x: number, y: number) => number[]
const PAINTS: Record<string, Paint> = {
  noise: (x, y) => [(x * 7919 + y * 104729) >> 3, x * y * 31, (x ^ y) * 57],
  flat: () => [12, 200, 77],
  ramp: (x, y) => [x + y * 3, 255 - x, y],
  // Rows that repeat, as most of a page's do, then others.
  blocks: (x, y) => [((x >> 3) * 57 + (y >> 4) * 31) % 256, y % 50 ? 240 : x, (x * (y >> 5)) % 256],
  text: (x, y) => ((x * 7919 + y) % 11 > 7 ? [255, 255, 255] : [20, 20, 24]),
}

/** Electron's bitmap of a picture: blue, green, red, alpha. */
function paint(width: number, height: number, color: Paint, alpha = 255) {
  const bitmap = Buffer.from(new ArrayBuffer(width * height * 4))
  const rgb = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [r, g, b] = color(x, y)
      bitmap.set([b, g, r, alpha], (y * width + x) * 4)
      rgb.set([r, g, b], (y * width + x) * 3)
    }
  return { bitmap, rgb }
}

/** Stands in for Electron's image: `toPNG` says it was asked. */
function image(width: number, height: number, bitmap = paint(width, height, PAINTS.ramp).bitmap) {
  const calls = { png: 0, bitmap: 0 }
  const made = {
    getSize: () => ({ width, height }),
    toBitmap: () => {
      calls.bitmap++
      const copy = Buffer.from(new ArrayBuffer(bitmap.length))
      copy.set(bitmap)
      return copy
    },
    toPNG: () => {
      calls.png++
      return Buffer.from('by Electron')
    },
  }
  return { image: made as unknown as NativeImage, calls }
}

describe('the encoder', () => {
  const sizes = [
    [1, 1],
    [1, 40],
    [40, 1],
    [3, 7],
    [333, 217],
    [781, 901], // over a piece of rows for zlib
  ]
  for (const [name, color] of Object.entries(PAINTS))
    test(`${name}: every pixel reads back`, async () => {
      for (const [width, height] of sizes) {
        const { bitmap, rgb } = paint(width, height, color)
        const read = decode((await encodePng({ bitmap, width, height })) as Buffer)
        expect([read.width, read.height, read.exact]).toEqual([width, height, true])
        expect(read.pixels.equals(rgb)).toBe(true)
      }
    })

  test('a row is compared with the one above as it was, not as it was written over', async () => {
    // The first row's filtered bytes, which take its place, are exactly the second row's pixels.
    const bitmap = Buffer.from([255, 20, 10, 255, 0, 10, 20, 255])
    const read = decode((await encodePng({ bitmap, width: 1, height: 2 })) as Buffer)
    expect([...read.pixels]).toEqual([10, 20, 255, 20, 10, 0])
  })

  test('each row takes the filter that leaves the least', async () => {
    const [width, height] = [60, 40]
    const row = width * 3
    for (const filter of [0, 1, 2, 3, 4]) {
      // Pixels that this filter, and no other, turns into numbers close to zero.
      const rows = Buffer.alloc((row + 1) * height)
      for (let i = 0; i < rows.length; i++)
        rows[i] = i % (row + 1) ? Math.floor(Math.abs(Math.sin(i) * 1e6) % 5) - 2 : filter
      const pixels = unfilter(rows, width, height).pixels
      const bitmap = Buffer.alloc(width * height * 4, 255)
      for (let i = 0; i < width * height; i++)
        for (let c = 0; c < 3; c++) bitmap[i * 4 + 2 - c] = pixels[i * 3 + c]
      const png = (await encodePng({ bitmap, width, height })) as Buffer
      const read = decode(png)
      expect(read.pixels.equals(pixels)).toBe(true)
      expect(read.used.filter((f) => f === filter).length).toBeGreaterThan(height * 0.8)
    }
  })

  test('the checksums and the ending are those of a PNG', async () => {
    const { bitmap } = paint(781, 901, PAINTS.noise)
    const png = (await encodePng({ bitmap, width: 781, height: 901 })) as Buffer
    const { crc32 } = await import('node:zlib')
    const types: string[] = []
    let at = 8
    while (at < png.length) {
      const size = png.readUInt32BE(at)
      types.push(png.toString('latin1', at + 4, at + 8))
      expect(png.readUInt32BE(at + 8 + size)).toBe(crc32(png.subarray(at + 4, at + 8 + size)))
      at += 12 + size
    }
    expect(at).toBe(png.length)
    expect(types).toEqual(['IHDR', 'IDAT', 'IEND'])
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
    expect([...png.subarray(24, 29)]).toEqual([8, 2, 0, 0, 0])
  })

  test('anything see-through is refused, wherever it is', async () => {
    const first = [30, 20, 10, 254]
    const clearWithColor = [255, 255, 255, 0]
    for (const [pixel, index] of [
      [first, 0],
      [clearWithColor, 0],
      [[64, 64, 64, 128], 34],
      [[0, 0, 0, 0], 5 * 7 - 1],
    ] as const) {
      const { bitmap } = paint(5, 7, PAINTS.ramp)
      bitmap.set(pixel, index * 4)
      expect(await encodePng({ bitmap, width: 5, height: 7 })).toBeNull()
    }
  })
})

describe('an image’s PNG', () => {
  test('is made on the thread, from the image’s pixels', async () => {
    const { rgb } = paint(64, 33, PAINTS.ramp)
    const { image: shot, calls } = image(64, 33)
    const png = await pngOf(shot)
    expect(Buffer.isBuffer(png)).toBe(true)
    expect(decode(png).pixels.equals(rgb)).toBe(true)
    expect(calls).toEqual({ png: 0, bitmap: 1 })
  })

  test('see-through ones and bitmaps of another size stay Electron’s', async () => {
    const glass = image(8, 8, paint(8, 8, PAINTS.flat, 128).bitmap)
    expect(String(await pngOf(glass.image))).toBe('by Electron')
    // A 2x image says its size in points: 4 x 4 for 8 x 8 pixels.
    const dense = image(4, 4, paint(8, 8, PAINTS.flat).bitmap)
    expect(String(await pngOf(dense.image))).toBe('by Electron')
    const empty = image(0, 0, Buffer.alloc(0))
    expect(String(await pngOf(empty.image))).toBe('by Electron')
    // None of that is a failure: the thread is still asked.
    const { image: shot, calls } = image(9, 9)
    await pngOf(shot)
    expect(calls.png).toBe(0)
  })

  const broken = (timeoutMs = 5000) =>
    pngMaker(pngThread(new URL('./fixtures/broken-png-worker.ts', import.meta.url), timeoutMs))

  test('a thread that ends, throws or never answers leaves it to Electron', async () => {
    for (const width of [1, 2, 3]) {
      const make = broken(width === 3 ? 300 : 5000)
      expect(String(await make(image(width, 1).image))).toBe('by Electron')
      // One failure isn't the end of it: the next one is the thread's again.
      expect([...(await make(image(9, 1).image))]).toEqual([9])
    }
  })

  test('a thread that keeps failing isn’t waited for again', async () => {
    const make = broken()
    const tries = [1, 1, 9].map((width) => image(width, 1))
    const made = await Promise.all(tries.map((t) => make(t.image)))
    expect(made.map(String)).toEqual(['by Electron', 'by Electron', 'by Electron'])
    expect(tries.map((t) => t.calls.bitmap)).toEqual([1, 1, 0])
  })

  test('failures now and then don’t add up', async () => {
    const make = broken()
    for (const width of [1, 9, 1, 9, 1]) await make(image(width, 1).image)
    expect([...(await make(image(9, 1).image))]).toEqual([9])
  })

  test('a missing thread file leaves it to Electron', async () => {
    const make = pngMaker(pngThread(new URL('./fixtures/no-such-worker.ts', import.meta.url), 5000))
    expect(String(await make(image(4, 4).image))).toBe('by Electron')
  })

  test('two at once: the second’s pixels are copied only when the first is done', async () => {
    const calls: string[] = []
    let finish: (png: Uint8Array) => void = () => {}
    const make = pngMaker({
      run: ({ width }) => {
        calls.push(`thread ${width}`)
        return new Promise((resolve) => {
          finish = resolve
        })
      },
    })
    const [one, two] = [image(1, 1), image(2, 1)]
    const both = [make(one.image), make(two.image)]
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect([one.calls.bitmap, two.calls.bitmap]).toEqual([1, 0])
    finish(new Uint8Array([1]))
    await both[0]
    await new Promise((resolve) => setTimeout(resolve, 20))
    finish(new Uint8Array([2]))
    expect([...(await both[1])]).toEqual([2])
    expect(calls).toEqual(['thread 1', 'thread 2'])
  })
})
