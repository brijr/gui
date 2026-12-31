/** At most this many pictures a second, and this large */
const CAPTURE = { frameRate: { max: 30 }, width: { max: 1920 }, height: { max: 1920 } }

/** What Gui's own page asks of the preview it records */
export const captureOptions: DisplayMediaStreamOptions = { video: CAPTURE, audio: false }

/**
 * Has Chromium send the picture again and again, or only as the page draws. A picture that comes
 * before the video listens, or less than 27 ms after another, is dropped. Where nothing moves no
 * other follows, so whatever waits for one asks for this meanwhile.
 */
export function repeatPicture(track: MediaStreamTrack | undefined, on: boolean) {
  // Left out, `min` stays what it was.
  const frameRate = { ...CAPTURE.frameRate, min: on ? 20 : 0 }
  // The capture may have ended.
  track?.applyConstraints({ ...CAPTURE, frameRate }).catch(() => undefined)
}

/** A canvas of the clip's size, and its context */
function surface(width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Couldn’t capture preview frames.')
  return { canvas, context }
}

/**
 * The picture a website's recording is made from: the last frame with the page's fields covered
 * (website-cover.ts), which stays while another page comes. A frame counts only if it was
 * captured after main said the page is covered, and main still says so of the same page with the
 * frame in hand: no other page can have begun to show in it.
 */
export class CoveredPicture {
  private shown
  private next
  /** The page main said is covered, and when that was known here */
  private page: number | null = null
  private since = Infinity
  /** When the video's latest frame was captured */
  private captured = 0
  private asking = false
  private repeating = false
  private track

  constructor(
    private video: HTMLVideoElement,
    { width, height }: HTMLCanvasElement,
    private ask: () => Promise<number | null>,
  ) {
    this.track = (video.srcObject as MediaStream).getVideoTracks()[0]
    this.shown = surface(width, height)
    this.next = surface(width, height)
    const onFrame = (_now: number, { captureTime = 0 }: VideoFrameCallbackMetadata) => {
      this.captured = captureTime
      video.requestVideoFrameCallback(onFrame)
    }
    video.requestVideoFrameCallback(onFrame)
  }

  get canvas() {
    return this.shown.canvas
  }

  /** Takes the video's latest frame, if it may be shown and is new; whether it did. */
  async update(): Promise<boolean> {
    if (this.asking) return false
    const { page, captured } = this
    const taken = captured > this.since
    if (taken) {
      const { canvas, context } = this.next
      context.drawImage(this.video, 0, 0, canvas.width, canvas.height)
      this.since = captured
    } else if (page !== null) return false
    this.asking = true
    const now = await this.ask().catch(() => null)
    this.asking = false
    if (now !== null && now === page) {
      ;[this.shown, this.next] = [this.next, this.shown]
      this.repeat(false)
      return true
    }
    this.page = now
    this.since = now === null ? Infinity : performance.now()
    // A page where nothing moves sends no frame by itself.
    if (now !== null) this.repeat(true)
    return false
  }

  /** Whether a first picture came, given `ms` for the page to load. */
  async first(ms: number): Promise<boolean> {
    const end = performance.now() + ms
    while (performance.now() < end && this.track.readyState === 'live') {
      if (await this.update()) return true
      await new Promise((resolve) => setTimeout(resolve, 1000 / 30))
    }
    return false
  }

  private repeat(on: boolean) {
    if (on !== this.repeating) repeatPicture(this.track, on)
    this.repeating = on
  }
}
