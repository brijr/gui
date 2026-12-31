import { type NativeImage, nativeImage } from 'electron'
import type { PreviewState } from '../shared/types'
import { pngOf } from './png'
import { within } from './web-session'

/**
 * The picture of a project's app on the start screen: the page as the user left it. It's taken
 * while the page is on screen, once it has been left alone for a moment, and as its tab goes out
 * of sight; so closing a tab, or Gui, never waits for one. Nothing here holds anything up, and
 * when no picture can be taken the last one stays.
 */

/** How long the page is left alone first: loaded, updated, or just used */
const STILL_MS = 1_500
/** Between two pictures, however much goes on */
const GAP_MS = 10_000
/** A page or phone that takes longer isn't pictured this time */
const ANSWER_MS = 2_000

/** The picture's size at most: a tile's shape, sharp at twice its width */
const WIDTH = 640
const HEIGHT = 400
const QUALITY = 80

type Shown = Pick<
  PreviewState,
  'visible' | 'website' | 'error' | 'loading' | 'selecting' | 'agentViewport'
>

/**
 * Whether the preview's page is the project's own app as the user sees it, the only page that's
 * pictured: not a website over it, an address that isn't the app's (`own`: a sign-in elsewhere, a
 * link), an error page (`status`, or one Gui shows in its place), one on its way, or the app as
 * it's being picked from or checked at the agent's size.
 */
export function showsApp(preview: Shown, page: { own: boolean; status: number }) {
  return (
    page.own &&
    page.status < 400 &&
    preview.visible &&
    !preview.website &&
    !preview.error &&
    !preview.loading &&
    !preview.selecting &&
    !preview.agentViewport
  )
}

/** The project's app in the preview, there to be pictured. */
export interface AppInSight {
  /** The project's folder */
  root: string
  take: () => Promise<NativeImage | null>
  /** Something lies over the app in its own page, such as its dev server's error */
  covered: () => Promise<boolean>
  /** Still the same page of the same opening: otherwise the picture may be another's */
  current: () => boolean
  /** It's a phone's screen, with the phone's own clock and bars on it */
  phone: boolean
}

export class AppPicture {
  private timer: NodeJS.Timeout | null = null
  /** The page may look different from its last picture */
  private changedSince = false
  /** Something lay over the app when it was last looked at */
  private wasCovered = false
  private taking = false
  private takenAt = 0

  constructor(
    /** `leaving`: its tab is on its way out of sight, no longer the window's active one. */
    private readonly inSight: (leaving: boolean) => AppInSight | null,
    private readonly keep: (root: string, jpeg: Buffer) => void,
    private readonly small: (
      image: NativeImage,
      phone: boolean,
    ) => Promise<Buffer | null> = smallPicture,
  ) {}

  /** The page loaded or updated, or somebody used it: pictured once it's left alone. */
  changed() {
    this.changedSince = true
    if (this.timer) clearTimeout(this.timer)
    const wait = Math.max(STILL_MS, this.takenAt + GAP_MS - Date.now())
    this.timer = setTimeout(() => void this.take(false), wait)
  }

  /** Its tab is in sight again: what couldn't be pictured, or changed meanwhile, is now. */
  shown() {
    if (this.changedSince) this.changed()
  }

  /**
   * The page is about to go out of sight: pictured now, unless it just was. A page changes by
   * itself too, as what it asked its server for comes in.
   */
  leaving() {
    if (this.changedSince || Date.now() - this.takenAt >= GAP_MS) void this.take(true)
  }

  /** The project is closing. */
  stop() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.changedSince = false
    this.wasCovered = false
  }

  private async take(leaving: boolean) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const app = this.inSight(leaving)
    // Not the app just now: it's pictured after its next change, or once its tab is in sight again.
    if (!app || this.taking) return
    this.taking = true
    this.changedSince = false
    this.takenAt = Date.now()
    let kept = false
    try {
      const answer = await within(Promise.all([app.take(), app.covered()]), ANSWER_MS)
      if (!answer) return
      const [image, covered] = answer
      const before = this.wasCovered
      this.wasCovered = covered
      // An error that goes just as its tab is left can still be in the picture.
      if (!image || covered || (leaving && before)) return
      const jpeg = await this.small(image, app.phone)
      if (!jpeg || !app.current()) return
      this.keep(app.root, jpeg)
      kept = true
    } catch (error) {
      console.error('[gui] couldn’t picture the app', error)
    } finally {
      this.taking = false
      // Still not pictured as it is now: tried again as it's left, or in sight again.
      if (!kept && app.current()) this.changedSince = true
    }
  }
}

/**
 * How a picture of the page is made small: a wide one is cut to a tile's shape from its top, a tall
 * one (a phone's) stays whole, and neither is made any larger.
 */
export function pictureSize(width: number, height: number) {
  const tall = height > width
  const part = tall
    ? { width, height }
    : {
        width: Math.min(width, Math.round((height * WIDTH) / HEIGHT)),
        height: Math.min(height, Math.round((width * HEIGHT) / WIDTH)),
      }
  const scale = Math.min(1, WIDTH / part.width, HEIGHT / part.height)
  return {
    part: { x: Math.floor((width - part.width) / 2), y: 0, ...part },
    size: {
      width: Math.max(1, Math.round(part.width * scale)),
      height: Math.max(1, Math.round(part.height * scale)),
    },
  }
}

/** A few levels apart is still one color: what a JPEG or a screen's own colors make of it */
const SAME = 6

/** Nothing on it: a page not drawn yet, or one whose app never came. `pixels` are BGRA. */
export function isBlank(pixels: Uint8Array) {
  for (let at = 4; at + 2 < pixels.length; at += 4)
    for (let channel = 0; channel < 3; channel++)
      if (Math.abs(pixels[at + channel] - pixels[channel]) > SAME) return false
  return true
}

/**
 * A phone's screen without its top and bottom, `rows` in all: its clock and its browser's bars are
 * there before the app is, and on an empty screen too.
 */
export function betweenBars(pixels: Uint8Array, rows: number) {
  const row = pixels.length / rows
  const bars = Math.ceil(rows / 8)
  return pixels.subarray(bars * row, (rows - bars) * row)
}

/** The picture as it's kept, a JPEG; null when there's nothing on it. */
async function smallPicture(image: NativeImage, phone: boolean): Promise<Buffer | null> {
  if (image.isEmpty()) return null
  const { width, height } = image.getSize()
  const { part, size } = pictureSize(width, height)
  const small = image.crop(part).resize({ ...size, quality: 'good' })
  if (small.isEmpty()) return null
  const pixels = small.toBitmap()
  if (isBlank(phone ? betweenBars(pixels, size.height) : pixels)) return null
  // By way of a PNG it has the web's colors, not the display's own (thumbnail.ts).
  return nativeImage.createFromBuffer(await pngOf(small)).toJPEG(QUALITY)
}
