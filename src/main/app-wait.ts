/**
 * Net errors (Electron's `did-fail-load` description) that mean nothing answered at all: the
 * port was closed, or the connection was taken and dropped without a word. What a dev server
 * does for a moment as it restarts, unlike a page that came back wrong.
 */
const NOTHING_ANSWERED = new Set([
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED',
  'ERR_EMPTY_RESPONSE',
  // Dropped before the request went out: macOS's name for it, and Windows's
  'ERR_SOCKET_NOT_CONNECTED',
  'ERR_CONNECTION_ABORTED',
])

/** How long the preview waits for the app to answer before it says the page couldn't load */
export const GIVE_UP_MS = 5_000
/** Between looks at the port while nothing listens there */
export const LOOK_MS = 250
/** After a load that something listening hung up on, before the next */
export const LOAD_AGAIN_MS = 1_000
/** Between looks once the message shows */
export const SLOW_LOOK_MS = 2_000
/**
 * After a load hung up on once the message shows. Each load takes the keyboard for a moment
 * (`keepKeyboard`, tab.ts), and an app that its own page crashes would start over each time.
 */
export const SLOW_LOAD_AGAIN_MS = 10_000

/** How a wait went: the page showed, the message did (the wait goes on), or it was ended. */
export type WaitOutcome = 'shown' | 'gave-up' | 'ended'

export interface AppWaitDeps {
  /** Whether something listens at the address's port now */
  answers(url: string): Promise<boolean>
  /** Loads the address in the preview, as a GET; settles once that load is over, however */
  load(url: string): Promise<unknown>
  /** A page is on its way into the preview already (Try again, the agent's reload) */
  busy(): boolean
  /** Says the page couldn't load, as it would have at once: `failure` is the latest error */
  giveUp(url: string, failure: string): void
  now(): number
  /** Runs `run` after `ms`; the result cancels it. */
  setTimer(run: () => void, ms: number): () => void
}

interface Wait {
  url: string
  /** The latest failure, which the message gives */
  failure: string
  /** When the first one came */
  since: number
  /** The message shows */
  gaveUp: boolean
  /** Its own load is on its way */
  loading: boolean
  /** That load, or the last one, failed as the first did: nothing answered */
  hungUp: boolean
  cancel: (() => void) | null
  waiters: Array<(outcome: WaitOutcome) => void>
}

/** `failure`, a net error, says nothing answered: a load the preview waits out (`AppWait`). */
export function nothingAnswered(failure: string) {
  return NOTHING_ANSWERED.has(failure)
}

/**
 * The preview waits for the app's own page when nothing answered at its address while its
 * server is still running: a dev server restarting just then (Vite after a config change,
 * `node --watch` after an edit) closes its port, or takes connections and hangs up, for a
 * moment. Rather than say at once that the app couldn't load, the preview goes on as a person
 * would: it asks the port, loads the page once something listens there, and looks again, one
 * load at a time and never while another is on its way. If the app hasn't answered after
 * GIVE_UP_MS, the message shows, as it would have at once, and the preview goes on looking,
 * less often, until the page replaces it. Its loads are plain GETs of the address, so a form
 * whose post failed is never posted again; and an address that answers without a page (a file
 * to download) is loaded once. A page that came without its scripts is waited for the same way
 * (`cutShort`). tab.ts says when a wait starts and what ends it (`stop`): ended, it leaves no
 * timer behind, and an answer that comes after is dropped.
 */
export class AppWait {
  private wait: Wait | null = null

  constructor(private readonly deps: AppWaitDeps) {}

  /** The address being waited for, while a wait goes on */
  get url() {
    return this.wait?.url ?? null
  }

  /** Waiting, and the message isn't showing: as far as anyone can see, the page is loading. */
  get silent() {
    return this.wait !== null && !this.wait.gaveUp
  }

  /** Its own load is on its way behind the message, which stays: nothing shows it loading. */
  get loadingBehind() {
    return this.wait?.gaveUp === true && this.wait.loading
  }

  /**
   * The app's page at `url` failed to load with `failure`, a net error for which nothing
   * answered (`nothingAnswered`): waits for it, or goes on waiting.
   */
  failed(url: string, failure: string) {
    const wait = this.wait
    if (wait?.url === url) {
      wait.failure = failure
      wait.hungUp = true
      return
    }
    this.end('ended')
    const next: Wait = {
      url,
      failure,
      since: this.deps.now(),
      gaveUp: false,
      loading: false,
      hungUp: false,
      cancel: null,
      waiters: [],
    }
    this.wait = next
    this.after(next, LOOK_MS)
  }

  /**
   * The page at `url` came, but nothing answered for a script of its own (`failure`): its server
   * went away in between, and the page is blank, or half there, with nothing in it to load it
   * again. Waits for it as for a page that didn't come, but once: what comes during a wait
   * shows as it is (false), so an app whose script never answers still shows.
   */
  cutShort(url: string, failure: string): boolean {
    if (this.wait) return false
    this.failed(url, failure)
    return true
  }

  /** The page is there. */
  shown() {
    this.end('shown')
  }

  /** Something else ends the wait: the server stopped, the project closed, the preview moved on. */
  stop() {
    this.end('ended')
  }

  /**
   * How the wait went, once that's known: at once when the message already shows, or when
   * there's no wait (null).
   */
  settled(): Promise<WaitOutcome | null> {
    const wait = this.wait
    if (!wait) return Promise.resolve(null)
    if (wait.gaveUp) return Promise.resolve('gave-up')
    return new Promise((resolve) => wait.waiters.push(resolve))
  }

  private after(wait: Wait, ms: number) {
    wait.cancel = this.deps.setTimer(() => void this.look(wait), ms)
  }

  private async look(wait: Wait) {
    wait.cancel = null
    // A load already on its way (Try again, the agent's reload) decides: this waits for it.
    const answers = !this.deps.busy() && (await this.deps.answers(wait.url).catch(() => false))
    const load = answers && this.wait === wait && !this.deps.busy()
    if (load) {
      wait.loading = true
      wait.hungUp = false
      await this.deps.load(wait.url).catch(() => undefined)
      wait.loading = false
      // It answered, but without a page (a file to download): asked again, it would only do the
      // same again.
      if (this.wait === wait && !wait.hungUp && !this.deps.busy()) {
        if (!wait.gaveUp) this.deps.giveUp(wait.url, wait.failure)
        return this.stop()
      }
    }
    this.goOn(wait, load)
  }

  private goOn(wait: Wait, loaded: boolean) {
    if (this.wait !== wait) return
    // Not while a load is on its way: it may yet be the page.
    if (!wait.gaveUp && !this.deps.busy() && this.deps.now() - wait.since >= GIVE_UP_MS) {
      wait.gaveUp = true
      this.deps.giveUp(wait.url, wait.failure)
      this.settle(wait, 'gave-up')
    }
    if (wait.gaveUp) this.after(wait, loaded ? SLOW_LOAD_AGAIN_MS : SLOW_LOOK_MS)
    else this.after(wait, loaded ? LOAD_AGAIN_MS : LOOK_MS)
  }

  private end(outcome: WaitOutcome) {
    const wait = this.wait
    if (!wait) return
    this.wait = null
    wait.cancel?.()
    wait.cancel = null
    this.settle(wait, outcome)
  }

  private settle(wait: Wait, outcome: WaitOutcome) {
    for (const resolve of wait.waiters.splice(0)) resolve(outcome)
  }
}
