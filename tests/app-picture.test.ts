import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import type { NativeImage } from 'electron'
import {
  type AppInSight,
  AppPicture,
  betweenBars,
  isBlank,
  pictureSize,
  showsApp,
} from '../src/main/app-picture'

// The picture of a project's app on the start screen (src/main/app-picture.ts): only ever the
// user's own app, and taken without anything waiting for it.

const app = {
  visible: true,
  website: null,
  error: null,
  loading: false,
  selecting: false,
  agentViewport: false,
}
const page = { own: true, status: 200 }

test('only the user’s own app is pictured, as they see it', () => {
  expect(showsApp(app, page)).toBe(true)
  // A page from a file, or one a service worker made up, has no status.
  expect(showsApp(app, { ...page, status: 0 })).toBe(true)

  const website = { url: 'https://example.com' } as never
  expect(showsApp({ ...app, website }, page)).toBe(false)
  // Somebody else's sign-in page, or a link followed out of the app.
  expect(showsApp(app, { ...page, own: false })).toBe(false)
  expect(showsApp(app, { ...page, status: 404 })).toBe(false)
  expect(showsApp(app, { ...page, status: 500 })).toBe(false)
  const error = { message: 'Nothing is answering' } as never
  expect(showsApp({ ...app, error }, page)).toBe(false)
  expect(showsApp({ ...app, visible: false }, page)).toBe(false)
  expect(showsApp({ ...app, loading: true }, page)).toBe(false)
  expect(showsApp({ ...app, selecting: true }, page)).toBe(false)
  expect(showsApp({ ...app, agentViewport: true }, page)).toBe(false)
})

const IMAGE = {} as NativeImage
/** What's in the preview, and what was kept of it. */
function preview() {
  const kept: string[] = []
  const now = {
    inSight: true,
    /** Another tab is shown */
    background: false,
    covered: false,
    page: 'home',
    /** Pictures asked for */
    asked: 0,
    take: async (): Promise<NativeImage | null> => IMAGE,
    blank: false,
  }
  const inSight = (leaving: boolean): AppInSight | null => {
    if (!now.inSight || (now.background && !leaving)) return null
    const { page } = now
    return {
      root: `/projects/${page}`,
      take: () => {
        now.asked++
        return now.take()
      },
      covered: async () => now.covered,
      current: () => now.page === page,
      phone: false,
    }
  }
  const picture = new AppPicture(
    inSight,
    (root) => kept.push(root),
    async () => (now.blank ? null : Buffer.from('jpeg')),
  )
  return { now, kept, picture }
}

/** Lets the timers of the next `ms` run, and what they start finish. */
async function pass(ms: number) {
  jest.advanceTimersByTime(ms)
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

test('a page is pictured once it has been left alone', async () => {
  const { now, kept, picture } = preview()
  picture.changed()
  await pass(1_000)
  picture.changed()
  await pass(1_000)
  expect(now.asked).toBe(0)
  await pass(1_000)
  expect(kept).toEqual(['/projects/home'])
  await pass(60_000)
  expect(now.asked).toBe(1)
})

test('a page that changed by itself is pictured as it’s left, but not twice in ten seconds', async () => {
  const { now, picture } = preview()
  picture.changed()
  await pass(2_000)
  picture.leaving()
  expect(now.asked).toBe(1)
  // What it asked its server for has come in.
  await pass(10_000)
  picture.leaving()
  expect(now.asked).toBe(2)
})

test('however much goes on, pictures are ten seconds apart', async () => {
  const { now, picture } = preview()
  for (let i = 0; i < 30; i++) {
    picture.changed()
    await pass(2_000)
  }
  // A minute of a click every two seconds: each puts it off, so it's only taken after a pause.
  expect(now.asked).toBeLessThanOrEqual(6)
  await pass(10_000)
  expect(now.asked).toBeGreaterThan(0)
})

test('a tab going out of sight has its last change pictured at once', async () => {
  const { now, kept, picture } = preview()
  picture.changed()
  await pass(2_000)
  now.page = 'about'
  picture.changed()
  picture.leaving()
  expect(now.asked).toBe(2)
  await pass(0)
  expect(kept).toEqual(['/projects/home', '/projects/about'])
  // The one its timer was for has been taken.
  await pass(60_000)
  expect(now.asked).toBe(2)
})

test('one that couldn’t be taken as its tab was left is taken as it’s left again', async () => {
  const { now, kept, picture } = preview()
  now.take = async () => null
  picture.changed()
  picture.leaving()
  await pass(0)
  now.take = async () => IMAGE
  picture.leaving()
  await pass(0)
  expect(kept).toEqual(['/projects/home'])
  // Nothing is left to picture.
  picture.leaving()
  expect(now.asked).toBe(2)
})

test('an app its agent changes behind another tab is pictured once it’s left again', async () => {
  const { now, kept, picture } = preview()
  now.background = true
  picture.changed()
  await pass(60_000)
  expect(now.asked).toBe(0)
  picture.leaving()
  await pass(0)
  expect(kept).toEqual(['/projects/home'])
})

test('an app its agent changed behind another tab is pictured once it’s in sight again', async () => {
  const { now, kept, picture } = preview()
  now.background = true
  picture.changed()
  await pass(60_000)
  now.background = false
  picture.shown()
  await pass(1_000)
  expect(now.asked).toBe(0)
  await pass(1_000)
  expect(kept).toEqual(['/projects/home'])
  // Only looked at again, it's as it was.
  picture.shown()
  await pass(60_000)
  expect(now.asked).toBe(1)
})

test('an error mended just as its tab is left isn’t pictured, and the mended app is', async () => {
  const { now, kept, picture } = preview()
  now.covered = true
  picture.changed()
  await pass(2_000)
  // Gone by the time the page is asked, but not yet from what was drawn.
  now.covered = false
  picture.leaving()
  await pass(0)
  expect(now.asked).toBe(2)
  expect(kept).toEqual([])
  picture.shown()
  await pass(20_000)
  expect(kept).toEqual(['/projects/home'])
})

test('the last picture stays while there’s no app to picture, and the next change tries again', async () => {
  const { now, kept, picture } = preview()
  const tries = async () => {
    picture.changed()
    await pass(20_000)
  }
  now.inSight = false
  await tries()
  expect(now.asked).toBe(0)
  now.inSight = true
  // Its dev server's error lies over it.
  now.covered = true
  await tries()
  now.covered = false
  now.blank = true
  await tries()
  now.blank = false
  now.take = async () => null
  await tries()
  now.take = () => Promise.reject(new Error('The page is gone'))
  await tries()
  expect(kept).toEqual([])
  now.take = async () => IMAGE
  await tries()
  expect(kept).toEqual(['/projects/home'])
})

test('a page that never answers holds nothing up', async () => {
  const { now, kept, picture } = preview()
  now.take = () => new Promise(() => {})
  picture.changed()
  await pass(2_000)
  expect(now.asked).toBe(1)
  // Given up on: the next change is pictured.
  await pass(2_000)
  now.take = async () => IMAGE
  picture.changed()
  await pass(20_000)
  expect(kept).toEqual(['/projects/home'])
})

test('a picture that comes once another page is there isn’t kept', async () => {
  const { now, kept, picture } = preview()
  let answer: (image: NativeImage) => void = () => {}
  now.take = () =>
    new Promise((resolve) => {
      answer = resolve
    })
  picture.changed()
  await pass(2_000)
  now.page = 'somebody-elses-sign-in'
  answer(IMAGE)
  await pass(0)
  expect(kept).toEqual([])
})

test('nothing is pictured once the project closed', async () => {
  const { now, picture } = preview()
  picture.changed()
  picture.stop()
  await pass(60_000)
  expect(now.asked).toBe(0)
})

test('a picture that can’t be made is said, not thrown', async () => {
  const said = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const picture = new AppPicture(
      () => ({
        root: '/projects/home',
        take: async () => IMAGE,
        covered: async () => false,
        current: () => true,
        phone: false,
      }),
      () => {},
      () => Promise.reject(new Error('The disk is full')),
    )
    picture.changed()
    await pass(2_000)
    expect(said).toHaveBeenCalledTimes(1)
  } finally {
    said.mockRestore()
  }
})

test('a wide page is cut to a tile’s shape from its top, and a phone’s screen stays whole', () => {
  // A Retina window's preview, taller than a tile: the bottom goes.
  expect(pictureSize(3200, 2400)).toEqual({
    part: { x: 0, y: 0, width: 3200, height: 2000 },
    size: { width: 640, height: 400 },
  })
  // Low and wide, with the drawer open: the same off both sides.
  expect(pictureSize(3200, 1000)).toEqual({
    part: { x: 800, y: 0, width: 1600, height: 1000 },
    size: { width: 640, height: 400 },
  })
  expect(pictureSize(1179, 2556)).toEqual({
    part: { x: 0, y: 0, width: 1179, height: 2556 },
    size: { width: 185, height: 400 },
  })
  // Never larger than it was, nor nothing.
  expect(pictureSize(320, 200).size).toEqual({ width: 320, height: 200 })
  expect(pictureSize(1, 9000).size).toEqual({ width: 1, height: 400 })
})

test('a page with nothing on it is blank, whatever its color', () => {
  const pixels = (count: number, color: [number, number, number]) =>
    new Uint8Array(Array.from({ length: count }, () => [...color, 255]).flat())
  expect(isBlank(pixels(100, [255, 255, 255]))).toBe(true)
  expect(isBlank(pixels(100, [20, 18, 17]))).toBe(true)
  const almost = pixels(100, [255, 255, 255])
  almost[41 * 4 + 1] = 252
  expect(isBlank(almost)).toBe(true)
  almost[41 * 4 + 1] = 120
  expect(isBlank(almost)).toBe(false)
})

test('a phone’s screen with only its own clock and bars on it is blank', () => {
  // 20 wide and 40 tall, black.
  const screen = new Uint8Array(20 * 40 * 4)
  const draw = (row: number) => screen.fill(255, row * 80 + 20, row * 80 + 60)
  // Its clock, and the bar at the bottom.
  draw(2)
  draw(38)
  expect(isBlank(screen)).toBe(false)
  expect(isBlank(betweenBars(screen, 40))).toBe(true)
  // The app's first words.
  draw(6)
  expect(isBlank(betweenBars(screen, 40))).toBe(false)
})
