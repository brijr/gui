import { afterAll, expect, test } from 'bun:test'

// The picture a website's recording is made from (src/renderer/src/app/covered-picture.ts), with
// stand-ins for the browser's: a page where nothing moves, whose capture sends a picture only while
// it's asked to repeat them.

const canvas = () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }) })
const before = Object.getOwnPropertyDescriptor(globalThis, 'document')
Object.defineProperty(globalThis, 'document', {
  value: { createElement: canvas },
  configurable: true,
})
afterAll(() => {
  if (before) Object.defineProperty(globalThis, 'document', before)
  else Reflect.deleteProperty(globalThis, 'document')
})
const { CoveredPicture } = await import('../src/renderer/src/app/covered-picture')

type OnFrame = (now: number, frame: { captureTime: number }) => void

function stillPage() {
  let heard: OnFrame | null = null
  let repeating: ReturnType<typeof setInterval> | undefined
  /** Each time the pictures were asked to repeat, or no longer */
  const asked: boolean[] = []
  const draw = () => {
    const hear = heard
    heard = null
    hear?.(0, { captureTime: performance.now() })
  }
  const track = {
    readyState: 'live',
    applyConstraints: async ({ frameRate }: { frameRate: { min?: number } }) => {
      // As in Chromium, a rate that's left out stays what it was.
      if (frameRate.min === undefined) return
      clearInterval(repeating)
      asked.push(frameRate.min > 0)
      if (!frameRate.min) return
      repeating = setInterval(draw, 1000 / frameRate.min)
    },
  }
  const video = {
    srcObject: { getVideoTracks: () => [track] },
    requestVideoFrameCallback: (hear: OnFrame) => {
      heard = hear
    },
  }
  return { video: video as unknown as HTMLVideoElement, asked, draw }
}

test('where nothing moves the picture is asked for until it has come, and then no more', async () => {
  const { video, asked, draw } = stillPage()
  let page = 1
  const picture = new CoveredPicture(
    video,
    canvas() as unknown as HTMLCanvasElement,
    async () => page,
  )
  expect(await picture.first(1000)).toBe(true)
  expect(asked).toEqual([true, false])
  expect(await picture.update()).toBe(false)

  // The same again for the next page the website goes to, once that draws.
  page = 2
  draw()
  for (let n = 0; n < 100 && asked.length < 4; n++) {
    await picture.update()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(asked).toEqual([true, false, true, false])
})
