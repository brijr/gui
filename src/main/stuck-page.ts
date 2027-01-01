import type { WebContents } from 'electron'

/** Between looks at whether the page has answered, and what it computed meanwhile */
const WAIT_MS = 500
/**
 * How long a page computes without a break before it's taken for one that never stops. Pages of a
 * few seconds' work go on by themselves, and lose nothing that way. It's the page's own computing
 * that counts, not the clock: a page that waits (on a dialog, a breakpoint, a server) uses none
 * of it, nor does one on a sleeping machine, and one short of a turn on a busy machine has longer.
 */
export const STUCK_MS = 9_000

type Page = Pick<
  WebContents,
  'getOSProcessId' | 'isDestroyed' | 'isDevToolsOpened' | 'isLoading' | 'mainFrame'
>

interface Request {
  /** Asks for the page again, in a new process */
  again: () => void
}

/**
 * A page in an endless loop holds back every other one: the next page, or the same one with its
 * code mended, needs the process the loop never leaves. So once a page is asked for, the one
 * that's there is asked whether it answers. If it has computed for STUCK_MS without a word, and
 * nothing has come, its process is ended for the one asked for. That happens once for each time
 * a page is asked for, and never on its own.
 */
export class StuckPage {
  private request: Request | null = null

  constructor(
    private readonly wc: Page,
    /** Seconds of CPU the process has used so far; undefined when that can't be told */
    private readonly cpu: (pid: number) => number | undefined,
    /** Ends the page's process, then asks `again` */
    private readonly end: (again: () => void) => void,
    private readonly wait = WAIT_MS,
  ) {}

  /** A page was just asked for. Asked for again meanwhile, the time the old one had goes on. */
  asked(again: () => void) {
    if (this.request) {
      this.request.again = again
      return
    }
    const request = { again }
    this.request = request
    this.look(request)
      // No page there to ask: it crashed, or is gone.
      .catch(() => undefined)
      .finally(() => {
        if (this.request === request) this.request = null
      })
  }

  /** What was asked for has come or failed, or isn't wanted any more. */
  over() {
    this.request = null
  }

  private async look(request: Request) {
    const { wc, wait } = this
    const most = (STUCK_MS / WAIT_MS) * wait
    let computed = 0
    await whileSilent(wc, this.cpu, wait, (ms) => {
      if (this.request !== request || !wc.isLoading()) return false
      computed += ms ?? 0
      return computed < most
    })
    if (computed >= most) this.end(request.again)
  }
}

/**
 * Asks the page whether it answers and, until it does, tells `each` after every `wait` how much
 * it computed meanwhile (ms), or null when that says nothing: Gui or the machine stood still, or
 * its DevTools are open. Over once it answers, is gone, or `each` says false. Rejects with no page
 * there to ask.
 */
export async function whileSilent(
  wc: Page,
  cpu: (pid: number) => number | undefined,
  wait: number,
  each: (ms: number | null) => boolean,
) {
  if (wc.isDestroyed()) return
  const pid = wc.getOSProcessId()
  let answered = false
  const over = () => {
    answered = true
  }
  // Refused, the page went away meanwhile: nothing is stuck.
  const answer = wc.mainFrame.executeJavaScript('0').then(over, over)
  let used: number | undefined
  for (;;) {
    const started = performance.now()
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      answer,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, wait)
      }),
    ])
    clearTimeout(timer)
    if (answered || wc.isDestroyed() || wc.getOSProcessId() !== pid) return
    const before = used
    used = cpu(pid)
    if (used === undefined) return
    // Held up itself (the machine slept, or Gui was busy), its answer may be right behind.
    const late = performance.now() - started > wait * 1.5
    // With its DevTools open, someone is looking into it, maybe at the loop itself.
    const unsaid = before === undefined || late || wc.isDevToolsOpened()
    // Its helper threads compute too, but no more counts than one busy thread could.
    if (!each(unsaid ? null : Math.min((used - before) * 1000, wait))) return
  }
}
