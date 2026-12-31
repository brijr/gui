import { CaptureInterrupted } from './errors'
import type { Inspector } from './inspector'
import { onScreen } from './page-capture'
import { inGuiWorld } from './page-script'

/**
 * Parts of a page that wait to be scrolled to: sections that fade in (IntersectionObserver, and
 * what's built on it: Motion's whileInView, react-intersection-observer) and images with
 * `loading="lazy"`. A full-page picture draws them without a scroll, so they'd be blank in it.
 *
 * They're woken by squeezing the page into its viewport for a few frames, top to bottom: every
 * observer sees its element come in. Nothing else about the page changes: it doesn't scroll, hears
 * no resize, and is laid out as it was (`vh` too), except what's fixed to the window, which is as
 * tall as the page meanwhile. A page with nothing waiting isn't touched.
 */

/** The most a full-page picture waits for what it woke; then it's taken as the page is. */
const WAKE_LIMIT_MS = 1500
/** Nothing has moved for this long: what was woken is all there. */
const STILL_MS = 100

/** The page, in Gui's world there (inGuiWorld): kept between the steps, and until it's left */
const WORLD = 'gui-unseen'

/**
 * How many parts wait in the page's first `end` CSS pixels, outside the viewport. Each counts
 * once: one that stays hidden once woken (a card's hover layer) is meant to.
 */
const FIND = (end: number) => `(() => {
  const woken = (globalThis.woken ??= new WeakSet())
  globalThis.waiting = []
  if (!document.body || document.documentElement.scrollHeight <= innerHeight) return 0
  const unseen = (el) => {
    const { top, bottom } = el.getBoundingClientRect()
    return (top < 0 || bottom > innerHeight) && bottom + scrollY > 0 && top + scrollY < ${end}
  }
  for (const el of document.body.querySelectorAll('*')) {
    if (woken.has(el)) continue
    const waits = el.tagName === 'IMG' && el.loading === 'lazy' && !el.complete
    if ((waits || getComputedStyle(el).opacity < 0.1) && el.getClientRects().length && unseen(el))
      waiting.push(el)
  }
  // A canvas behind the page would be drawn again as tall as all of it.
  const fixed = (el) => el && (getComputedStyle(el).position === 'fixed' || fixed(el.parentElement))
  if (waiting.length && [...document.querySelectorAll('canvas')].some(fixed)) waiting = []
  for (const el of waiting) woken.add(el)
  return waiting.length
})()`

/**
 * Squeezes the page, down to the last part that waits, into the middle half of the viewport, so
 * an observer that wants its element some way in (a rootMargin) is content too. Ends with the page
 * drawn as it was.
 *
 * What's below that part is cut off meanwhile, so it doesn't come into view: a list that loads more
 * once its end is seen would grow. A pixel short, for an end right at the part's edge.
 *
 * What's in view stays in view, so nothing there leaves and comes back. But a menu that marks the
 * section you're at now marks the last that came in: when something in view was marked anew, the
 * page leaves the viewport once more, and what comes back in is what is in view.
 */
const SQUEEZE = (end: number) => `(async () => {
  const { scrollY: y, innerHeight: height } = window
  const page = document.documentElement.scrollHeight
  // Where a part's end is, and where it will be: many slide up as they fade in.
  const ends = (el) => {
    const now = el.getBoundingClientRect().bottom + y
    let laid = el.offsetHeight
    for (let at = el; at; at = at.offsetParent) laid += at.offsetTop + (at === el ? 0 : at.clientTop)
    return laid >= 0 ? Math.min(now, laid) : now
  }
  const last = Math.max(...waiting.map(ends))
  const reach = Math.max(y + height, Math.min(last, ${end}))
  const cut = Math.floor(reach - 1 - document.body.getBoundingClientRect().top - y)
  globalThis.wokenAt = document.timeline.currentTime
  const sheet = new CSSStyleSheet()
  document.adoptedStyleSheets.push(sheet)
  // Three: laid out and observed in the first, told in the second, and what that changes is in the third.
  const drawn = async () => {
    for (let i = 0; i < 3; i++)
      await new Promise((next) => { requestAnimationFrame(next); setTimeout(next, 200) })
  }
  // Where a style itself put the page is undone; a scroll of the user's meanwhile is theirs.
  const put = (style) => {
    const { scrollX: left, scrollY: top } = window
    sheet.replaceSync(style)
    if (scrollX !== left || scrollY !== top) scrollTo({ left, top, behavior: 'instant' })
  }
  const back = () => put('')
  const move = (top, scale) => put(\`
    html { min-height: \${page}px !important; scroll-snap-type: none !important; overflow-anchor: none !important }
    body { transition: none !important; transform-origin: 0 0 !important; translate: 0 \${top}px !important; scale: 1 \${scale} !important;
      clip-path: inset(-99999px -99999px calc(100% - \${cut}px) -99999px) !important }\`)
  const marks = new Map()
  const note = (records) => {
    for (const { target, attributeName, oldValue } of records) {
      const was = marks.get(target) ?? marks.set(target, {}).get(target)
      if (!(attributeName in was)) was[attributeName] = oldValue
    }
  }
  const observer = new MutationObserver(note)
  observer.observe(document, {
    subtree: true, attributeOldValue: true,
    attributeFilter: ['class', 'aria-current', 'aria-selected', 'data-active', 'data-state'],
  })
  try {
    move(y + height / 4, height / 2 / reach)
    await drawn()
    back()
    await drawn()
    note(observer.takeRecords())
    const marked = [...marks].some(([el, was]) => {
      const { top, bottom, height: tall } = el.getBoundingClientRect()
      return tall && bottom > 0 && top < innerHeight && !waiting.includes(el) &&
        Object.entries(was).some(([name, value]) => el.getAttribute(name) !== value)
    })
    globalThis.cameBack = marked
    if (marked) {
      move(-2 * page - height, 1)
      await drawn()
      back()
      await drawn()
    }
  } finally {
    observer.disconnect()
    back()
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((other) => other !== sheet)
  }
})()`

/** Resolves once what was woken has loaded and stopped moving, or after `ms`. */
const SETTLE = (ms: number) => `(async () => {
  const images = waiting.filter((el) => el.tagName === 'IMG')
  const look = () => waiting.map((el) => getComputedStyle(el).opacity).join()
  const parts = new Set(waiting)
  const inPart = (el) => el && (parts.has(el) || inPart(el.parentElement))
  // Of what was woken (or came back into view), and with an end: not a slideshow, or a spinner.
  const moving = ({ playState, startTime, effect }) => playState === 'running' &&
    !(startTime < wokenAt) && effect?.getComputedTiming().endTime < Infinity &&
    (cameBack || inPart(effect.target))
  const over = performance.now() + ${ms}
  let since = performance.now(), before = look()
  while (performance.now() < over && performance.now() - since < ${STILL_MS}) {
    await new Promise((next) => { requestAnimationFrame(next); setTimeout(next, 200) })
    const now = look()
    if (now !== before || images.some((image) => image.isConnected && !image.complete) ||
      document.getAnimations().some(moving)) since = performance.now()
    before = now
  }
})()`

/** The page a picture is taken of, and what keeps its squeeze out of the user's sight. */
export interface UnseenPage {
  inspector: Pick<Inspector, 'command' | 'whileDrawing'>
  wc: Parameters<typeof onScreen>[0]
  /** Runs `act` with a picture of the page as it is over it */
  covered: <T>(act: () => Promise<T>) => Promise<T>
}

/**
 * Has what waits to be seen in the page's first `end` CSS pixels show itself, for a full-page
 * picture taken right after; true when something waited, and the page may have grown. What can't
 * be woken is pictured as it is, but a page that was left meanwhile isn't there yet to picture:
 * CaptureInterrupted.
 */
export async function wakeUnseen({ inspector, wc, covered }: UnseenPage, end: number) {
  const ask = (script: string) => inGuiWorld(inspector, script, WORLD)
  if (!(await ask(FIND(end)).catch(() => 0))) return false
  const began = performance.now()
  try {
    await inspector.whileDrawing(!onScreen(wc), async () => {
      await covered(() => ask(SQUEEZE(end)))
      const time = WAKE_LIMIT_MS - (performance.now() - began)
      if (time > 0) await ask(SETTLE(time))
    })
  } catch {
    // On the same page, all is as it was: the squeeze takes itself off. The next page has a
    // world of its own, with nothing of this in it.
    if (!(await ask('"waiting" in globalThis').catch(() => false))) throw new CaptureInterrupted()
  }
  return true
}
