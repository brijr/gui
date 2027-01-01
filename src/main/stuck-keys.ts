import { app, type Input, Menu, type MenuItem, type WebContents } from 'electron'
import { QUIT, wayOut } from '../shared/shortcuts'
import { STUCK_MS, whileSilent } from './stuck-page'

/** Between looks at whether the page has answered, and what it computed meanwhile */
const WAIT_MS = 250
/**
 * How long a page computes without answering before its keys are taken for dead. It's the page's
 * own computing that counts (stuck-page.ts): one that waits on an alert or a breakpoint uses none.
 */
const SILENT_MS = 1_500
/** A page that computes less of a wait than this is waiting for something, not stuck. */
const WAITING = 0.1

type Page = Pick<
  WebContents,
  | 'focusedFrame'
  | 'getOSProcessId'
  | 'isDestroyed'
  | 'isDevToolsOpened'
  | 'isLoading'
  | 'mainFrame'
  | 'setIgnoreMenuShortcuts'
>

/** A question the page hasn't answered yet */
interface Asked {
  /** What it computed since, without a break (ms) */
  computed: number
  /** It was given a key as it was asked, and its preload hasn't said that it arrived */
  unheard: boolean
  /** It was on its way in as it was asked */
  loading: boolean
}

/**
 * The menu's keys go to the page first, which hands on those it has no use for. One in an endless
 * loop never does, and Reload, Close Tab and the rest were dead. So a page given one of those keys
 * is asked whether it answers. Once it has computed on for SILENT_MS without answering, and
 * without the key having arrived, the next such key runs its menu item at once, and the page never
 * gets it. Nothing runs unless a key was just pressed, and a page that hears its keys keeps them.
 */
export class StuckKeys {
  private asked: Asked | null = null
  /**
   * Answers to come before the menu takes what the page hands on again: what it was given before
   * a key was taken would run a second time. They only get fewer, until another key is taken.
   */
  private ignoring = 0
  /** Keys with Ctrl or ⌘ it was given that its preload hasn't said arrived */
  private given = 0
  /** Those of them from before the last one taken */
  private before = 0
  private next: NodeJS.Timeout | undefined
  /** The page's preload can't say when a key arrives, so none is taken */
  private deaf = false

  constructor(
    private readonly wc: Page,
    /** Seconds of CPU the process has used so far; undefined when that can't be told */
    private readonly cpu: (pid: number) => number | undefined,
    private readonly wait = WAIT_MS,
  ) {}

  /** Does the page still answer? */
  private ask(unheard: boolean) {
    const { wc, wait } = this
    const asked: Asked = { computed: 0, unheard, loading: wc.isLoading() }
    this.asked = asked
    whileSilent(wc, this.cpu, wait, (ms) => {
      if (this.asked !== asked) return false
      if (ms !== null) asked.computed = ms < wait * WAITING ? 0 : asked.computed + ms
      return true
    })
      // No page there to ask: it crashed, or is gone.
      .catch(() => undefined)
      .finally(() => {
        if (this.asked === asked) this.answered()
      })
  }

  /** It's gone, or another page took its place. */
  over() {
    this.deaf = false
    // What it was given and never heard went with it.
    this.given = 0
    this.before = 0
    this.answered()
  }

  /**
   * It answered, or there's none to. While ignoring, it's asked once more, since it may have
   * answered before the keys it was given: each time only after a wait, and with one fewer to go,
   * so this ends however a page that's gone may answer.
   */
  private answered() {
    this.asked = null
    if (!this.ignoring) return
    this.ignoring--
    clearTimeout(this.next)
    this.next = setTimeout(() => {
      if (this.wc.isDestroyed()) return
      if (!this.ignoring) {
        this.wc.setIgnoreMenuShortcuts(false)
        // Any still out never arrived, such as those of an embedded page.
        this.given -= this.before
        this.before = 0
      } else if (!this.asked) this.ask(false)
    }, this.wait)
  }

  /**
   * A key reached the page (src/preload/preview.ts). One that splits its work up hears its keys
   * long before it gets round to answering. They arrive in turn, so after one from since the last
   * was taken, all those before it have been handed on, and the menu takes the next.
   */
  heard() {
    if (this.asked) this.asked.unheard = false
    if (this.given) this.given--
    if (this.before) this.before--
    else if (this.ignoring) {
      this.ignoring = 1
      this.answered()
    }
  }

  /** From now on this page's preload can't tell. */
  deafen() {
    this.deaf = true
  }

  /**
   * A key pressed in the page. True when it was the menu's and the page is stuck: it's run, and
   * the page mustn't get it. Never one that isn't the user's.
   */
  takes(input: Input, users = true): boolean {
    if (users && this.runs(input)) return true
    if (input.type === 'keyDown' && (input.control || input.meta)) this.given++
    return false
  }

  private runs(input: Input): boolean {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing) return false
    const accelerator = wayOut({
      key: input.key,
      code: input.code,
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
    })
    // An embedded page's keys are its own: it may be fine, and says nothing of hearing them.
    const { focusedFrame, mainFrame } = this.wc
    if (!accelerator || (focusedFrame && focusedFrame !== mainFrame)) return false
    const run = this.stuck && command(accelerator)
    if (!run) {
      if (!this.asked?.unheard) this.ask(true)
      return false
    }
    this.ignoring = 2
    this.before = this.given
    this.wc.setIgnoreMenuShortcuts(true)
    // Not inside the page's own event, which closing its tab would end.
    setTimeout(run, 0)
    return true
  }

  private get stuck() {
    const { asked, wc, wait } = this
    if (!asked?.unheard || this.deaf || wc.isDevToolsOpened()) return false
    // On its way in, a page runs all its code at once, which may take seconds. Not so the page
    // that's stuck while another is asked for, such as with Reload.
    const loading = asked.loading && wc.isLoading()
    return asked.computed >= ((loading ? STUCK_MS : SILENT_MS) / WAIT_MS) * wait
  }
}

/** What the app menu does for those keys, if it can be chosen now. */
function command(accelerator: string): (() => void) | null {
  // On a Mac the system runs that item, and clicking it from here does nothing.
  if (accelerator === QUIT) return () => app.quit()
  const all = (menu: Menu | null): MenuItem[] =>
    menu?.items.flatMap((item) => [item, ...all(item.submenu ?? null)]) ?? []
  const item = all(Menu.getApplicationMenu()).find((item) => item.accelerator === accelerator)
  return item?.enabled ? () => item.click() : null
}
