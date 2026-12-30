import type { Input, MemoryInfo, WebContents } from 'electron'

/** How long a page has to answer, in each of its waits (`watchForFreeze`). */
const ANSWER_MS = 2000
/**
 * Waits a page may go unanswered before it's ended whatever it's doing (32 s): one that
 * computes that long without a break is likely in an endless loop. A little more than the
 * 30 s Windows gives an app to hand over what was copied from it, which holds the page it's
 * pasted into. Also how long after the machine wakes, or Gui's GPU process goes away, that a
 * page that's only waiting is given.
 */
const MOST_WAITS = 16
/** Of one core, over a wait: a page that used this much is busy, not stuck. */
const BUSY_PAGE = 0.1
/**
 * Of one core, over a wait: Gui's main and GPU processes together working this hard may be
 * what an idle page is waiting on (a pasted image being encoded, shaders compiling).
 */
const BUSY_REST = 0.5
/**
 * Of all the machine's cores, over a wait: with hardly any left (a build, another app), an idle
 * page may only be waiting for its turn on one.
 */
const FULL_MACHINE = 0.95
/** The processes a page waits on: main, for the clipboard and fonts, and the GPU process. */
const REST = new Set(['Browser', 'GPU'])

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** One of Gui's processes and what it has used, as `app.getAppMetrics()` lists it. */
export interface ProcessUse {
  pid: number
  /** `Tab` for a page, `Browser` for main, `GPU`, `Utility` and so on */
  type: string
  /** Seconds of CPU since it started; unset where Electron can't tell */
  cpu?: number
  /** In KB; unset on Linux, whatever Electron's types say */
  memory?: MemoryInfo
}

/** What Gui's processes and the whole machine have used so far. */
export interface Reading {
  processes: readonly ProcessUse[]
  /** The time all the machine's cores have run, and how much of it they sat idle */
  cores: { total: number; idle: number }
  /** KB of memory the machine has free */
  free: number
}

/** Something that held the machine or Gui's drawing up a moment ago. */
export interface Disturbance {
  /** When, by `now()` */
  at: number
  /** The machine woke or its screen was unlocked; Gui's GPU process went away */
  by: 'wake' | 'gpu'
}

/**
 * How a page that didn't answer looked over its last full wait, for its crash report: one that
 * was ended, or that answered after all.
 */
export interface Unanswered {
  /** What it was asked after: it got the keyboard, a key, a click, or was pasted into */
  asked: 'keyboard' | 'key' | 'click' | 'paste'
  /**
   * busy: it kept computing. waiting: it sat idle while Gui's main or GPU process worked, or
   * the machine had no core to spare, which it may have been waiting on. idle: it sat idle, and
   * neither was so. unknown: its CPU time couldn't be read. crashed: only its process was left
   */
  state: 'busy' | 'waiting' | 'idle' | 'unknown' | 'crashed'
  /** How long it had to answer, or took to, without the waits main or the machine held up */
  ms: number
  /** Shares of one core the page, and Gui's main and GPU processes, used over its last wait */
  page: number | null
  rest: number | null
  /** The page's memory after that wait: Windows takes back what a resting page doesn't use */
  memory: MemoryInfo | null
  /** Share of all its cores the machine used over that wait, and KB of memory it had free */
  machine: number | null
  free: number | null
  /** Waits that ran long because main or the machine was held up, which don't count */
  heldUp: number
  /** It was asked just after the machine woke, or Gui's GPU process went away */
  after: Disturbance['by'] | null
}

export interface PageWatch {
  /** Waits in a row a page may sit idle before it's ended */
  patience: number
  /** Takes down where the page's process stands, before it's ended */
  trace(pid: number): Promise<void>
  /** Ends the process and loads the page again */
  revive(unanswered: Unanswered): void
  /** It sat idle for two waits or more, and then answered: nothing else says what held it */
  cameBack(unanswered: Unanswered): void
  read(): Reading
  /** It crashed, though its process is still there: the system is saving a dump of it (Linux) */
  crashed(pid: number): boolean
  /** The last time the machine woke or Gui's GPU process went away, if it has */
  disturbance(): Disturbance | null
  now?(): number
}

type Look = Pick<Unanswered, 'state' | 'page' | 'rest' | 'memory' | 'machine' | 'free'>

/** How a page and the machine did over a wait of `ms`, from what was read before and after it. */
export function look(pid: number, before: Reading | null, after: Reading, ms: number): Look {
  const was = new Map(before?.processes.map(({ pid, cpu }) => [pid, cpu]))
  const used = ({ pid, cpu }: ProcessUse) => {
    const earlier = was.get(pid)
    return cpu === undefined || earlier === undefined ? null : Math.max(0, cpu - earlier)
  }
  const mine = after.processes.find((process) => process.pid === pid)
  const ran = before ? after.cores.total - before.cores.total : 0
  const around = {
    // What can't be read is given as 0.
    memory: mine?.memory?.peakWorkingSetSize ? mine.memory : null,
    machine: before && ran > 0 ? 1 - (after.cores.idle - before.cores.idle) / ran : null,
    free: after.free || null,
  }
  const page = mine ? used(mine) : null
  if (page === null || ms <= 0) return { state: 'unknown', page: null, rest: null, ...around }
  // Not other pages, or helpers like the iPhone's: the user's own previews may compute all
  // they like, and no page waits on them.
  let rest = 0
  for (const process of after.processes) {
    if (process.pid !== pid && REST.has(process.type)) rest += used(process) ?? 0
  }
  const seconds = ms / 1000
  const share = { page: page / seconds, rest: rest / seconds }
  const held = share.rest >= BUSY_REST || (around.machine ?? 0) >= FULL_MACHINE
  const state = share.page >= BUSY_PAGE ? 'busy' : held ? 'waiting' : 'idle'
  return { state, ...share, ...around }
}

/**
 * What a crash report says of a page ended because it stopped answering: fixed words and
 * numbers, never anything of the page's, nor which key it got or what was pasted.
 */
export function stoppedResponding(it: Unanswered) {
  return `stopped responding to ${what(it)}: ${it.state} ${secs(it)}${parts(it)}`
}

/** What one says of a page that sat idle for a while, and then answered. */
export function stoodStill(it: Unanswered) {
  return `stood still (answered ${secs(it)} after ${what(it)}: ${it.state}${parts(it)})`
}

const what = ({ asked }: Unanswered) => (asked === 'keyboard' ? 'the keyboard' : `a ${asked}`)
const secs = ({ ms }: Unanswered) => `${Math.round(ms / 1000)} s`

/** How the page and the machine looked, each part after a comma; what couldn't be read is left out. */
function parts({ page, rest, memory, machine, free, heldUp, after }: Unanswered) {
  const percent = (share: number) => `${Math.round(share * 100)}%`
  const mb = (kb: number) => Math.round(kb / 1024)
  return [
    page !== null && rest !== null && `page cpu ${percent(page)}, main+gpu cpu ${percent(rest)}`,
    memory && `page ${mb(memory.workingSetSize)} of ${mb(memory.peakWorkingSetSize)} MB in memory`,
    machine !== null && `machine cpu ${percent(machine)}`,
    free !== null && `${mb(free)} MB free`,
    heldUp > 0 && `${heldUp} held up`,
    after === 'wake' && 'after a wake',
    after === 'gpu' && 'after a GPU restart',
  ]
    .filter(Boolean)
    .map((part) => `, ${part}`)
    .join('')
}

/**
 * Ctrl+V or ⌘V, with Shift (on a Mac ⌥⇧) for plain text, or Shift+Insert. V is told by its key's
 * place too, as an Arabic layout, say, has another letter there. With Alt alone it's Voice mode.
 */
export function isPaste({ type, key, code, control, meta, shift, alt }: Input) {
  if (type !== 'keyDown') return false
  if (key === 'Insert') return shift
  const v = code === 'KeyV' || key.toLowerCase() === 'v'
  return v && (control || meta) && (shift || !alt)
}

/**
 * Notices when one of Gui's own pages freezes. A page can lock up for good inside Chromium with
 * nothing running in it: it shows its last frame and ignores every click and key, and another
 * tab and back doesn't help. (The chat has, as a pick handed it the keyboard.) Chromium says so
 * only 15 seconds after a click or key went unanswered, so the page is asked itself, a moment
 * after the user turns to it: it got the keyboard, a key, or a click.
 *
 * Not answering isn't enough to end it: a page may only be busy (a long chat drawn on a slow
 * laptop), or waiting on Gui's main or GPU process, or for its turn on a machine that's full.
 * One whose process sits idle for `patience` waits in a row, with none of that, is stuck, and is
 * ended at once. One that keeps computing, or waits while Gui works or the machine is full, is
 * given until `MOST_WAITS`. So is one asked just after the machine
 * wakes, or Gui's GPU process goes away, as a page comes back from those slowly, and one just
 * pasted into, which waits for the app the text was copied from. One that crashed, and whose
 * process Linux keeps while it saves a dump, is ended after its first wait: nobody else says so.
 */
export function watchForFreeze(wc: WebContents, watch: PageWatch, wait = ANSWER_MS) {
  const now = watch.now ?? Date.now
  let asking = false
  /** Loads the page started: one that loads again meanwhile can't answer what was asked */
  let loads = 0
  /** When it was last pasted into */
  let pastedAt = Number.NEGATIVE_INFINITY

  const ask = async (by: Unanswered['asked']) => {
    // What was just asked of it may be what freezes it.
    await sleep(wait / 4)
    // Loading, it can't answer yet; with its DevTools open, it may be stopped at a breakpoint.
    if (wc.isDestroyed() || wc.isLoadingMainFrame() || wc.isDevToolsOpened()) return
    const pid = wc.getOSProcessId()
    const loadsAsked = loads
    const asked = now()
    // Told by when, not by what had it asked: Ctrl alone has a page asked, and V follows.
    const pasted = asked - pastedAt < wait
    let answered = false
    let refused = false
    const answer = wc.mainFrame.executeJavaScript('0').then(
      () => {
        answered = true
      },
      () => {
        refused = true
      },
    )
    // Crashed, loading again or being debugged: not frozen, or not to be judged.
    const gone = () =>
      refused ||
      wc.isDestroyed() ||
      wc.getOSProcessId() !== pid ||
      loads !== loadsAsked ||
      wc.isLoadingMainFrame() ||
      wc.isDevToolsOpened()
    // What Gui and the machine used is read only once it hasn't answered: a page that does
    // costs nothing more.
    let before: Reading | null = null
    let seen: Look | null = null
    /** When it was turned to, or pasted into; later by every wait that was held up */
    let since = pasted ? pastedAt : asked - wait / 4
    let waited = 0
    let fair = 0
    let idle = 0
    let heldUp = 0
    for (;;) {
      const started = now()
      await Promise.race([answer, sleep(wait)])
      if (gone()) return
      const took = now() - started
      // A wait that ran long is main or the whole machine held up (it slept): the answer may
      // be waiting behind it, so it doesn't count, and the next ones have to. Held up that
      // often, it can't be told; it's asked again when turned to.
      const long = took > wait * 1.5
      if (long) idle = 0
      // The wait its answer cut short isn't looked at: what held it shows in the full ones.
      if (answered) break
      const latest = watch.read()
      seen = look(pid, before, latest, took)
      before = latest
      const crashed = watch.crashed(pid)
      if (crashed) seen = { ...seen, state: 'crashed' }
      if (long) {
        since += took
        if (++heldUp >= MOST_WAITS) return
        continue
      }
      idle = seen.state === 'busy' || seen.state === 'waiting' ? 0 : idle + 1
      fair++
      waited += took
      const disturbed = watch.disturbance()
      const calm = !disturbed || now() - disturbed.at > MOST_WAITS * wait
      const stuck = crashed || (idle >= watch.patience && calm && !pasted)
      if (!stuck && fair < MOST_WAITS) continue
      // A moment for an answer behind the last wait: on Windows and Linux, nothing is traced.
      await Promise.all([watch.trace(pid), Promise.race([answer, sleep(wait / 8)])])
      if (gone()) return
      break
    }
    if (!seen) return
    const disturbed = watch.disturbance()
    const shaken = disturbed !== null && disturbed.at > asked - MOST_WAITS * wait
    const unanswered: Unanswered = {
      asked: pasted ? 'paste' : by,
      ...seen,
      ms: answered ? now() - since : waited,
      heldUp,
      after: shaken ? disturbed.by : null,
    }
    if (!answered) watch.revive(unanswered)
    // One that was busy, or came back slowly from a wake, was held by what's known already.
    else if (idle >= 2 && seen.state === 'idle' && !shaken) watch.cameBack(unanswered)
  }

  const turnedTo = (by: Unanswered['asked']) => {
    if (asking) return
    asking = true
    ask(by)
      .catch((error) => console.error('[gui] couldn’t ask a page whether it answers', error))
      .finally(() => {
        asking = false
      })
  }
  wc.on('did-start-loading', () => {
    loads++
  })
  wc.on('focus', () => turnedTo('keyboard'))
  wc.on('before-input-event', (_event, input) => {
    if (isPaste(input)) pastedAt = now()
    turnedTo('key')
  })
  wc.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown') turnedTo('click')
  })
  // Gui's menus paste through these, and no key comes: the one it draws on Linux
  // (popup-menu.ts), and the system's on Windows, where Paste is Electron's own. The Mac's
  // menus paste by themselves, which nothing here hears (⌘V is a key).
  for (const paste of ['paste', 'pasteAndMatchStyle'] as const) {
    const run = wc[paste].bind(wc)
    wc[paste] = () => {
      pastedAt = now()
      turnedTo('click')
      run()
    }
  }
}
