interface Page {
  url: string
  /** It's on its way: the preview's own request, or that of the page before it, reloading */
  coming: boolean
  /** It's the app: what comes shows */
  taken: boolean
  /** Shows what came, held back until it's known to be the app; null while nothing has */
  show: (() => void) | null
}

export interface EarlyPageDeps {
  /** Loads the address in the preview */
  load(url: string): void
  /** Stops the load on its way */
  stop(): void
}

/**
 * The page the preview asks for while Gui still finds out where the app is. Gui looks at `/`
 * itself first (dev-server.ts), and a page that reads a database or an API would be waited for
 * twice: once by that look, once by the preview. So when an address is likely the app's and slow
 * to answer, the preview asks for it at the same time. Gui's look decides, as it always did: the
 * preview's answer is held back at its first bytes (`answered`), before it replaces anything or
 * runs, until the address is the app's (`take`) or isn't (`drop`).
 */
export class EarlyPage {
  private page: Page | null = null
  /** Tells whoever took the page that its load is over */
  private settle: (() => void) | null = null

  constructor(private readonly deps: EarlyPageDeps) {}

  /** Asked for, and not known to be the app: nobody hears how it's doing. */
  get unsure() {
    return this.page !== null && !this.page.taken
  }

  ask(url: string) {
    this.page = { url, coming: true, taken: false, show: null }
    this.deps.load(url)
  }

  /**
   * A page at `url` is on its way into the preview, instead of any other. After a restart the
   * page of the last run often reloads itself once its server is back, which is as good.
   * Anything else (a link, an agent's address) is none of this one's business.
   */
  started(url: string) {
    if (this.page?.url !== url) this.page = null
    if (!this.page) return
    this.page.coming = true
    this.page.show = null
  }

  /**
   * The server answered the preview's request for the page at `url`. True when that's held back,
   * or left for another: then `show` isn't the caller's to call.
   */
  answered(url: string, status: number, show: () => void): boolean {
    const { page } = this
    if (!page?.coming || page.url !== url) return false
    // An error to one of two requests at once may be about the two (a database being made on
    // the first): it's never shown, but asked for again by itself.
    const failed = status >= 400
    if (!page.taken) {
      page.coming = !failed
      page.show = show
      return true
    }
    this.page = null
    if (failed) this.deps.load(url)
    return failed
  }

  /** Another page came into the preview, or this one without being held back. */
  came() {
    if (this.page) this.page.coming = false
  }

  /** Nothing is on its way into the preview any more: what was has come, or failed. */
  stopped() {
    this.came()
    this.settle?.()
    this.settle = null
  }

  /**
   * The app is at `url`: shows its page once it's there, and settles once its load is over. Null
   * when it isn't on its way (it's another address, or it failed), and has to be asked for.
   */
  take(url: string): Promise<void> | null {
    const { page } = this
    if (!page?.coming || page.taken || page.url !== url) {
      this.drop()
      return null
    }
    const load = new Promise<void>((resolve) => {
      this.settle = resolve
    })
    page.taken = true
    if (page.show) {
      this.page = null
      page.show()
    }
    return load
  }

  /** It isn't the app, or nobody wants it any more. What was held back goes with its request. */
  drop() {
    const { page } = this
    this.page = null
    if (page && !page.taken) this.deps.stop()
  }
}
