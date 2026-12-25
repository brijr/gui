import type { WebContents } from 'electron'

/**
 * How long a page's late parts are waited for once its HTML is all in: an image, embed, font or
 * script that hasn't answered yet, and may never. Longer than text stays invisible while its web
 * font loads (3 s), and than a dev server takes to make most large images for the first time.
 */
export const LATE_PARTS_MS = 5_000
/** Between looks at whether only late parts are left */
const LOOK_MS = 100

type PageEvents = Pick<WebContents, 'on' | 'off' | 'isDestroyed' | 'isLoading'>

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * How far the page in a view has come. Chromium calls a page loading until its last part is in,
 * so one image that never answers keeps it loading for good. Here a page that's all there but for
 * such parts counts as arrived (`late`): its own HTML came to its end, LATE_PARTS_MS went by, its
 * own scripts came, and it draws. One still on its way (asked for, redirected, streaming its HTML,
 * held blank by a stylesheet, not built yet by its own scripts, failed or crashed) never does, so
 * whoever waits goes on waiting as Chromium says.
 */
export class PageArrival {
  /** The page in the view; null while another is on its way, whatever still shows meanwhile */
  private page: { ready: boolean; drawn: boolean } | null = null
  /** When its late parts began to count: what it starts to load after gets as long again */
  private since = Number.POSITIVE_INFINITY

  /**
   * Both asked once its HTML is in. `scripts`: whether the page's own scripts have all come: an
   * app may be blank, or a spinner, until they do. `drawn`: whether the page draws now.
   */
  constructor(
    private readonly wc: PageEvents,
    private readonly scripts: () => Promise<boolean>,
    private readonly drawn: () => Promise<boolean>,
  ) {
    wc.on('did-start-navigation', this.onStart)
    wc.on('did-start-loading', this.onLoading)
    wc.on('did-navigate', this.onCommit)
    wc.on('dom-ready', this.onReady)
    wc.on('render-process-gone', this.onGone)
  }

  // Also a frame's, or a move within the page (a client-side router's): what that shows is new.
  private readonly onStart = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (event.isMainFrame && !event.isSameDocument) this.page = null
    this.since = Date.now()
  }

  private readonly onLoading = () => {
    this.since = Date.now()
  }

  private readonly onCommit = () => {
    this.page = { ready: false, drawn: false }
  }

  // The last page's can still come while the next is on its way, and so can an error page's.
  private readonly onReady = () => {
    if (!this.page) return
    this.page.ready = true
    this.since = Date.now()
  }

  private readonly onGone = () => {
    this.page = null
  }

  /** The page is there and drawn, and parts of it are still loading that Gui stopped waiting for. */
  get unfinished() {
    return this.page?.drawn === true && !this.wc.isDestroyed() && this.wc.isLoading()
  }

  /** The page is all there but for its late parts, which have had their time. */
  get late() {
    return this.page?.drawn === true && this.waited
  }

  private get waited() {
    return this.page?.ready === true && Date.now() - this.since >= LATE_PARTS_MS
  }

  /** Asks a page whose late parts had their time whether it draws, until it does once. */
  private async look() {
    const { page, since } = this
    if (!page || page.drawn || !this.waited) return this.late
    if (await this.scripts().catch(() => false)) {
      // Once is enough: a stylesheet can hold back only a page's first drawing.
      page.drawn = await this.drawn().catch(() => false)
    } else if (this.since === since) {
      // Once they come they have a page to build, so its late parts get their time again.
      this.since = Date.now()
    }
    return this.late
  }

  /** Resolves as `load` does, or once only late parts are left, looked for up to `ms`. */
  async orLate<T>(load: Promise<T>, ms: number): Promise<T | undefined> {
    const until = Date.now() + ms
    let over = false
    const late = new Promise<undefined>((resolve) => {
      const look = async () => {
        while (!over && Date.now() < until) {
          if (await this.look()) return resolve(undefined)
          await sleep(LOOK_MS)
        }
      }
      void look()
    })
    try {
      return await Promise.race([load, late])
    } finally {
      over = true
    }
  }

  /** `orLate` for a page `load` asks for: until it's on its way, the one there is the last one. */
  next<T>(load: () => Promise<T>, ms: number): Promise<T | undefined> {
    this.since = Number.POSITIVE_INFINITY
    return this.orLate(load(), ms)
  }

  dispose() {
    this.page = null
    if (this.wc.isDestroyed()) return
    this.wc.off('did-start-navigation', this.onStart)
    this.wc.off('did-start-loading', this.onLoading)
    this.wc.off('did-navigate', this.onCommit)
    this.wc.off('dom-ready', this.onReady)
    this.wc.off('render-process-gone', this.onGone)
  }
}
