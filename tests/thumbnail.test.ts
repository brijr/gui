import { expect, spyOn, test } from 'bun:test'
import { type NativeImage, nativeImage } from 'electron'
import { thumbnail } from '../src/main/thumbnail'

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
