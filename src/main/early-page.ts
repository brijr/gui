interface Page {
  url: string
  /** It's on its way: the preview's own request, or that of the page before it, reloading */
  coming: boolean
  /** Lets go of what came, held back until the address is known to be the app's */
  held: (() => void) | null
  /** It came, or failed: it's in the preview's history */
  there: boolean
}

/** The two ways on for an answer the preview got; one of them has to be taken. */
export interface Answer {
  /** It goes into the preview, whatever it is */
  show(): void
  /** The same request goes out again instead, as part of the same load */
  again(): void
}

/**
 * The headers that have the page at `url` asked for again: a redirect to itself, with a GET. The
 * page of the last run may have been a form's result, and a form isn't to be sent once more.
 */
export const askAgain = (url: string) => ({
  statusLine: 'HTTP/1.1 303 See Other',
  responseHeaders: { location: [url] },
})

export interface EarlyPageDeps {
  /** Loads the address in the preview */
  load(url: string): void
  /** Stops the load on its way, and with it what's held back of it */
  stop(): void
}

/**
 * The page the preview asks for while Gui still finds out where the app is. Gui looks at `/`
 * itself first (dev-server.ts), and a page that reads a database or an API would be waited for
 * twice: once by that look, once by the preview. So when an address is likely the app's and slow
 * to answer, the preview asks for it at the same time. Gui's look decides, as it always did: the
 * preview's answer is held back at its first bytes (`answered`), before it replaces anything or
 * runs, until the address is the app's (`take`) or isn't (`drop`). Only then: once the address is
 * known nothing is held, and the load is one like any other.
 *
 * An error to one of two requests at once may be about the two (a database being made on the
 * first), so one that came before the address was known, or after Gui's own request got a page,
 * isn't shown: the page is asked for once more, by itself.
 */
export class EarlyPage {
  /** Only until it's known whether it's the app */
  private page: Page | null = null
  /** The app's page is still on its way, and Gui's own request got it */
  private fine = false
  /** Tells whoever took the page that its load is over */
  private settle: (() => void) | null = null
  /** Addresses whose page came without a request to hold back: a service worker's do. */
  private readonly unheld = new Set<string>()
  /** An early page that was let go of, until another comes */
  private gone: Page | null = null

  constructor(private readonly deps: EarlyPageDeps) {}

  /** Asked for, and not known to be the app: nobody hears how it's doing. */
  get unsure() {
    return this.page !== null
  }

  ask(url: string) {
    // With a `#`, loading it again once it's the app would only move within the page.
    if (this.unheld.has(url) || url.includes('#')) return
    this.page = { url, coming: true, held: null, there: false }
    this.deps.load(url)
  }

  /**
   * A page at `url` is on its way into the preview, instead of any other. After a restart the
   * page of the last run often reloads itself once its server is back, which is as good.
   * Anything else (a link, an agent's address) is none of this one's business.
   */
  started(url: string) {
    this.fine = false
    this.page = this.page?.url === url ? { url, coming: true, held: null, there: false } : null
  }

  /**
   * The server answered the preview's request for the page at `url`. True when that's taken care
   * of here, now or once the address is known: then `answer` isn't the caller's to show.
   */
  answered(url: string, status: number, answer: Answer): boolean {
    const failed = status >= 400
    if (this.page?.coming && this.page.url === url) {
      this.page.held = failed ? answer.again : answer.show
      return true
    }
    const again = failed && this.fine
    this.fine = false
    if (again) answer.again()
    return again
  }

  /**
   * A page came into the preview: the early one, without being held back, or another. The latter
   * gives the address of an early page that got there before it: it was never shown, so Back
   * isn't to go there.
   */
  came(): string | null {
    const { page, gone } = this
    this.gone = null
    if (!page) return gone?.there ? gone.url : null
    page.coming = false
    page.there = true
    this.unheld.add(page.url)
    return null
  }

  /** The load of `url` failed, maybe just as it was let go of. It's to be asked for again. */
  failed(url: string) {
    for (const page of [this.page, this.gone]) {
      if (page?.url !== url) continue
      page.coming = false
      page.there = true
    }
  }

  /** Nothing is on its way into the preview any more: what was has come, or failed. */
  stopped() {
    if (this.page) this.page.coming = false
    this.settle?.()
    this.settle = null
  }

  /**
   * The app is at `url`: shows its page once it's there, and settles once its load is over. Null
   * when it isn't on its way (it's another address, or it failed), and has to be asked for.
   * `fine`: Gui's own request got a page there.
   */
  take(url: string, fine: boolean): Promise<void> | null {
    const { page } = this
    if (!page?.coming || page.url !== url) {
      this.drop()
      // The app's own address stays behind Back, failed or not.
      if (page?.url === url) this.gone = null
      return null
    }
    const load = new Promise<void>((resolve) => {
      this.settle = resolve
    })
    this.page = null
    if (page.held) page.held()
    else this.fine = fine
    return load
  }

  /** It isn't the app, or nobody wants it any more. What was held back goes with its request. */
  drop() {
    const { page } = this
    this.page = null
    if (!page) return
    this.gone = page
    this.deps.stop()
  }
}
