import { expect, spyOn, test } from 'bun:test'
import { type NativeImage, nativeImage } from 'electron'
import { largePicture, thumbnail } from '../src/main/thumbnail'

/** An image that notes each encoding, with its size. */
function image(name: string, width: number, height: number, log: string[]) {
  const encode = <T>(what: string, result: T) => {
    log.push(`${name} ${what} ${width}x${height}`)
    return result
  }
  const self = {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: (size: { width: number; height: number }) => image(name, size.width, size.height, log),
    toPNG: () => encode('png', Buffer.from(name)),
    toDataURL: () => encode('png', `data:image/png;base64,${name}`),
    toJPEG: () => encode('jpeg', Buffer.from(name)),
    toBitmap: () => encode('pixels', Buffer.from(name)),
  }
  return self as unknown as NativeImage
}

test('a copy of the screen is encoded only once it is small, in the colors a PNG of it has', () => {
  const log: string[] = []
  const read = spyOn(nativeImage, 'createFromDataURL').mockImplementation(() =>
    image('read back', 320, 180, log),
  )
  try {
    const shown = thumbnail(image('copy', 1600, 900, log))
    expect(log).toEqual(['copy png 320x180', 'read back jpeg 320x180'])
    expect(shown).toBe(`data:image/jpeg;base64,${Buffer.from('read back').toString('base64')}`)
    // A picture that was read from a file or a pick already is: encoded once.
    log.length = 0
    thumbnail({ data: 'AAAA', mimeType: 'image/png' })
    expect(log).toEqual(['read back jpeg 320x180'])
  } finally {
    read.mockRestore()
  }
})

/** Has the computer make an image of pixels meanwhile, noted as read from `pixels`. */
async function withPixels(log: string[], work: () => Promise<void>) {
  const electron = nativeImage as Partial<typeof nativeImage>
  const had = electron.createFromBitmap
  electron.createFromBitmap = ((_: Buffer, { width, height }: { width: number; height: number }) =>
    image('pixels', width, height, log)) as typeof nativeImage.createFromBitmap
  try {
    await work()
  } finally {
    electron.createFromBitmap = had
  }
}

test('a large picture is made small enough first, in the web’s colors, a step at a time', async () => {
  const log: string[] = []
  await withPixels(log, async () => {
    // Everything else that waits has its turn before each step.
    const others = setInterval(() => log.at(-1) !== 'others' && log.push('others'), 1)
    const copy = image('copy', 2880, 1440, log)
    const { resize } = copy
    copy.resize = (size) => {
      log.push('copy resized')
      return resize(size)
    }
    const large = await largePicture(copy)
    clearInterval(others)
    expect(log).toEqual([
      'others',
      'copy resized',
      'others',
      'copy pixels 1200x600',
      'others',
      'pixels jpeg 1200x600',
    ])
    expect(large).toEqual({
      src: `data:image/jpeg;base64,${Buffer.from('pixels').toString('base64')}`,
      size: { width: 1200, height: 600 },
    })
    // A tall one by its height, and one with fewer pixels as it is.
    expect((await largePicture(image('tall', 800, 3000, log)))?.size).toEqual({
      width: 320,
      height: 1200,
    })
    expect((await largePicture(image('button', 480, 320, log)))?.size).toEqual({
      width: 480,
      height: 320,
    })
  })
})

test('there is no large picture where the thumbnail has as many pixels, or none was taken', async () => {
  const log: string[] = []
  await withPixels(log, async () => {
    expect(await largePicture(null)).toBeNull()
    expect(await largePicture(image('small button', 240, 120, log))).toBeNull()
    // A long strip's thumbnail keeps its short side, so it's the longer one.
    expect(await largePicture(image('nav bar', 2880, 100, log))).toBeNull()
    expect(log).toEqual([])
  })
})
