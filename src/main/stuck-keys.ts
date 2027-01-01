import { app, type Input, Menu, type MenuItem, type WebContents } from 'electron'
import { QUIT, wayOut } from '../shared/shortcuts'
import { STUCK_MS, whileSilent } from './stuck-page'
import { within } from './within'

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
  | 'getOSProcessId'
  | 'isDestroyed'
  | 'isDevToolsOpened'
  | 'isLoading'
  | 'mainFrame'
  | 'setIgnoreMenuShortcuts'
>

/**
 * The menu's keys go to the page first, which hands on those it has no use for. One in an endless
 * loop never does, and Reload, Close Tab and the rest were dead. So a click or one of those keys
 * has the page asked whether it answers, and once it has computed on for SILENT_MS without, the
 * next such key runs its menu item at once, and the page never gets it. Nothing runs unless a key
 * was just pressed, and what a page that answers does with its keys isn't touched.
 */
export class StuckKeys {
  /** What the page was asked last, until it answers; `computed` since then, without a break */
  private asked: { computed: number } | null = null
  /** Keys it was given before one was taken: it may hand those on once it's free again */
  private ignoring = false
  private clicked: NodeJS.Timeout | null = null

  constructor(
    private readonly wc: Page,
    /** Seconds of CPU the process has used so far; undefined when that can't be told */
    private readonly cpu: (pid: number) => number | undefined,
    private readonly wait = WAIT_MS,
  ) {}

  /**
   * The user clicked in the page. What that starts may be what gets it stuck, so it's asked a
   * moment later: the first key pressed then finds out.
   */
  click() {
    if (this.clicked) clearTimeout(this.clicked)
    this.clicked = setTimeout(() => this.ask(), this.wait * 2)
  }

  /** Does the page still answer? */
  private ask() {
    if (this.asked) return
    const asked = { computed: 0 }
    this.asked = asked
    const { wc, wait } = this
    whileSilent(wc, this.cpu, wait, (ms) => {
      if (this.asked !== asked) return false
      if (ms !== null) asked.computed = ms < wait * WAITING ? 0 : asked.computed + ms
      return true
    })
      // No page there to ask: it crashed, or is gone.
      .catch(() => undefined)
      .finally(() => {
        if (this.asked === asked) this.over()
      })
  }

  /** It answered, or another page took its place. */
  over() {
    this.asked = null
    if (this.ignoring) void this.listenAgain()
  }

  /**
   * A key pressed in the page. True when it was the menu's and the page is stuck: it's run, and
   * the page mustn't get it.
   */
  takes(input: Input): boolean {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing) return false
    const accelerator = wayOut({
      key: input.key,
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
    })
    if (!accelerator) return false
    const run = this.stuck && command(accelerator)
    if (!run) {
      this.ask()
      return false
    }
    // Pressed before, and nothing happened: handed on later, it would run a second time.
    this.ignoring = true
    this.wc.setIgnoreMenuShortcuts(true)
    // Not inside the page's own event, which closing its tab would end.
    setTimeout(run, 0)
    return true
  }

  private get stuck() {
    const { asked, wc, wait } = this
    if (!asked || wc.isDestroyed() || wc.isDevToolsOpened()) return false
    // On its way in, a page runs all its code at once, which may take seconds.
    return asked.computed >= ((wc.isLoading() ? STUCK_MS : SILENT_MS) / WAIT_MS) * wait
  }

  /** What it was given before is behind it once it answers again, a moment after that. */
  private async listenAgain() {
    const { wc, wait } = this
    let free = true
    try {
      free = (await within(wc.mainFrame.executeJavaScript('true'), wait * 4)) !== null
    } catch {
      // It crashed, or is gone, and its keys with it.
    }
    // Stuck again meanwhile: `over` says when it isn't.
    if (!free && !wc.isDestroyed()) return this.ask()
    await new Promise((resolve) => setTimeout(resolve, wait))
    if (wc.isDestroyed() || this.stuck) return
    this.ignoring = false
    wc.setIgnoreMenuShortcuts(false)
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
