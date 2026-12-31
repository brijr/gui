import type { NativeImage, WebContents } from 'electron'
import {
  CROP_MARGIN,
  type PageRect,
  pagePoint,
  pageRectFrom,
  pageRectFromViewport,
  viewportRectFrom,
  viewportRectFromPage,
} from '../shared/coords'
import type { PreviewTarget } from '../shared/device'
import { shortcutText } from '../shared/shortcuts'
import type {
  CopiedPart,
  ElementContext,
  Rect,
  RulerGuide,
  StartCommandInput,
} from '../shared/types'
import {
  base64Bytes,
  type DecodedImage,
  encodeWithin,
  MAX_AGENT_IMAGE_BYTES,
  MAX_IMAGE_HEIGHT,
  MAX_IMAGE_WIDTH,
} from './agent-image'
import { CaptureInterrupted } from './errors'
import { alignGuides, describeAlignment } from './guide-alignment'
import { type InnerScroll, innerScroll } from './inner-scroll'
import type { ContrastInfo } from './inspect-details'
import type { ForcedState, Inspector, InspectorSession } from './inspector'
import { isLoopback, sameLoopbackOrigin } from './loopback'
import type { OwnNames } from './own-names'
import { copyShown, drawnAgain, onScreen } from './page-capture'
import { PhoneTools, phoneRefusal, type ShownPhone } from './phone-tools'
import {
  type AgentPointer,
  type InputPace,
  NOT_OWN_APP,
  PreviewInteractions,
  type SnapshotOptions,
} from './preview-interactions'
import { type MotionRequest, planMotion } from './preview-motion-format'
import type { Problems } from './problems'
import { navigationTarget } from './public-address'
import { isAllowedAppUrl } from './remote-url'
import { logTail } from './startup'
import { wakeUnseen } from './unseen-parts'
import type { VariationsInput } from './variations'

const MAX_FULL_PAGE_HEIGHT = 8000
/**
 * The compositor's texture limit, in device pixels: past it, a full-page capture repeats
 * the page instead of continuing it.
 */
const MAX_CAPTURE_PIXELS = 16_384
/** First visits can compile the route on demand, which takes a while on large apps. */
const NAVIGATION_TIMEOUT_MS = 30_000
const RELOAD_TIMEOUT_MS = 10_000
/** The longest preview_wait waits, for anything */
export const MAX_WAIT_MS = 15_000
/** How often preview_wait looks again */
const WAIT_POLL_MS = 150
/** Media queries, layout, and lazy content settling after a viewport change. */
export const SETTLE_MS = 400
/** Restoring the viewport resizes the page asynchronously; how long to wait for its width. */
const RESIZE_WAIT_MS = 500

/**
 * Records the scroll offsets of an element's ancestors (nested scrollers and the page)
 * and returns a function that puts them back. Page JavaScript; its result is never read.
 */
const SAVE_SCROLL = `function () {
  const saved = []
  for (let node = this.parentElement; node; node = node.parentElement) {
    saved.push([node, node.scrollLeft, node.scrollTop])
  }
  return () => {
    for (const [node, left, top] of saved) node.scrollTo({ left, top, behavior: 'instant' })
  }
}`

/**
 * Whether an element's box extends past a clipping ancestor (a nested scroller or overflow
 * container, excluding the root document/body which captureBeyondViewport handles directly).
 */
const CLIPPED_BY_SCROLLER = `function () {
  if (!this.isConnected) return false
  const rect = this.getBoundingClientRect()
  for (let el = this.parentElement; el; el = el.parentElement) {
    if (el === document.documentElement || el === document.body) continue
    const style = getComputedStyle(el)
    const clipX = style.overflowX !== 'visible'
    const clipY = style.overflowY !== 'visible'
    if (!clipX && !clipY) continue
    const box = el.getBoundingClientRect()
    if (clipX && (rect.left < box.left - 1 || rect.right > box.right + 1)) return true
    if (clipY && (rect.top < box.top - 1 || rect.bottom > box.bottom + 1)) return true
  }
  return false
}`

export interface Screenshot {
  data: string
  mimeType: 'image/png' | 'image/jpeg'
  width: number
  height: number
  viewportWidth: number
  /** Where a tall capture was cut (CSS pixels from its top), or null when it wasn't */
  cutAt: number | null
  /** The height it would have had uncut, in CSS pixels */
  fullHeight: number
  /** For a full page: the panel the page scrolls in instead, of which only what's in view is here */
  inner: InnerScroll | null
}

/** What a full-page picture has of the page; null when that's all of it. */
export function copiedPart({
  cutAt,
  fullHeight,
  inner,
}: Pick<Screenshot, 'cutAt' | 'fullHeight' | 'inner'>): CopiedPart | null {
  // Rounded down, for a page that's cut never to be "100%" there, nor "0%".
  if (cutAt !== null)
    return { part: 'top', percent: Math.max(1, Math.floor((cutAt / fullHeight) * 100)) }
  return inner && { part: 'view' }
}

export type ColorScheme = 'light' | 'dark'

export interface ScreenshotOptions {
  selector?: string
  width?: number
  fullPage?: boolean
  /** Emulate `prefers-color-scheme` for this capture alone, then restore. */
  colorScheme?: ColorScheme
  /** For the user rather than the agent: a PNG at the display's own resolution, uncapped. */
  fullResolution?: boolean
  /**
   * With `selector`: frame the element the way an earlier crop of it was framed (see
   * `matchingArea`) rather than with the agent's margin.
   */
  matching?: { area: Rect; element: Rect }
  /** Instead of a selector: this part of the page (page coordinates, CSS pixels), for Gui */
  area?: Rect
  fallbackToVisible?: boolean
}

/** A screenshot of part of the page, and which part (page coordinates, CSS pixels). */
export interface FramedScreenshot extends Screenshot {
  area: Rect
  /** Parts of the page were still loading as it was taken, and may be missing (page-arrival.ts) */
  unfinished?: boolean
}

/** What was copied from the screen, not encoded yet. */
type Copied = Omit<FramedScreenshot, 'data' | 'mimeType'> & { image: NativeImage; jpeg: boolean }

const encode = ({ image, jpeg, ...rest }: Copied): FramedScreenshot => ({
  ...rest,
  // guard-ok no-encoding-on-main: at most what's on screen; larger parts of a page come as JPEG
  data: (jpeg ? image.toJPEG(80) : image.toPNG()).toString('base64'),
  mimeType: jpeg ? 'image/jpeg' : 'image/png',
})

/** The page the tools act on: the user's app, or a website the agent opened (website.ts). */
export interface PageDeps {
  /**
   * `app`: the user's app on its local dev server (or a canvas frame). `website`: a public
   * website, in its own signed-out session, where typing into password and payment fields is
   * refused.
   */
  kind: 'app' | 'website'
  wc: WebContents
  inspector: Inspector
  /**
   * Inspects a node with its source path relative to the repo root (resolving a monorepo
   * app's paths against its own folder first), without the screenshot. A website has none.
   */
  inspectNode: (backendNodeId: number) => Promise<ElementContext>
  /** How large the page is drawn in the user's device frame; 1 without one (viewport.ts) */
  viewScale: () => number
  /** Inside the inspector's lock: puts the user's viewport (device frame or none) back */
  restoreViewport: () => Promise<void>
  /**
   * Runs `run` with the preview showing a viewport `width` CSS px wide, the way the user would
   * pick one: it resizes there first, and back a moment after (agent-viewport.ts). Runs `run`
   * as it is when it can't (the preview is out of sight). The user's app only.
   */
  atWidth?: <T>(width: number, run: () => Promise<T>) => Promise<T>
  /**
   * Runs `act` with a picture of the page as it is over it, for the user not to see what goes on
   * underneath (unseen-parts.ts). The user's app only: a website is pictured as it is.
   */
  covered?: <T>(act: () => Promise<T>) => Promise<T>
  /** Inside the inspector's lock: the width the page's viewport lays out at; null filling the view */
  shownWidth?: () => number | null
  /**
   * preview_point: a walkthrough step drawn over the page (null node: a caption on its own).
   * False when the user can't see it: the preview is hidden, or they're picking.
   */
  guide: (node: number | null, caption: string | null) => boolean
  /** The agent's pointer the user watches: each input's target first, at a pace they can follow */
  pointer: AgentPointer
  /** The user's app: reloads it past a page that's stuck, too (stuck-page.ts) */
  reload?: () => void
  /** Something that happened on the page since the last tool, to tell the agent once */
  notice?: () => string | null
  /**
   * False once the project opening these tools belong to is closed or replaced: a call still
   * running then stops before it touches the next project's preview.
   */
  live?: () => boolean
  /**
   * `app` only: the origins the user's app is at (its dev server's, or a canvas's own). A page
   * elsewhere, even on this machine (another project's server, a database UI), isn't theirs.
   */
  origins?: () => string[]
  /**
   * `app` only: the user attached this server by address, so `localhost`, 127.0.0.1 and [::1] on
   * its port are one app. Not for a server Gui started: another project's can hold the same
   * port on the other address family (DevServer's `pinnedUrl`).
   */
  loopbackAliases?: () => boolean
  /** `app` only: names the user said are this project's own app; `origins` still says where */
  ownNames?: () => OwnNames | undefined
  /** `app` only: approved remote origin when previewing a remote dev server; null/absent for local. */
  remoteOrigin?: () => string | null
  /** `app` only: what to tell the agent when the preview shows none of `origins` */
  elsewhere?: string
}

/** What the agent learns from preview_inspect: the element, its box in page CSS pixels. */
export interface InspectedElement {
  url: string
  viewport: { width: number; height: number }
  tag: string
  /** A selector React gave it, when it says more than the tag */
  selector?: string
  text?: string
  attributes?: Record<string, string>
  outerHTML?: string
  /** Page (document) CSS pixels, the space guides and fullPage screenshots use */
  pageBox: PageRect
  styles: Record<string, string>
  /** Winning CSS custom-property expressions (`var(--…)`) that produced `styles` */
  tokens?: Record<string, string>
  /** Actual platform font families Chromium rendered for this element, by glyph count */
  renderedFonts?: string[]
  /** WCAG 2.1 text contrast against the effective painted background (omitted over images/gradients) */
  contrast?: ContrastInfo
  /** For each state asked for, the styles that differ in it ("initial": back to the default) */
  states?: Partial<Record<ForcedState, Record<string, string>>>
  componentStack?: string[]
  source?: ElementContext['source']
}

/** The website the agent can open in the preview in place of the app (website.ts). */
export interface WebsiteHost {
  /** The website showing in the preview, or null when the preview shows the app */
  shown: () => PageTools | null
  /** Opens `url` (http or https, public) in the website, opening it first; where it landed */
  open: (url: URL) => Promise<string>
  /**
   * The agent going back to the app: the website closes and its session is cleared, and any
   * note that the user went back is forgotten (the agent is on the app now, as it asked)
   */
  close: () => void
  /**
   * Why the website closed under the agent (the user went back to their app), once, for its
   * next page tool to say; null otherwise
   */
  takeClosedNote: () => string | null
}

export interface PreviewToolsDeps extends Omit<PageDeps, 'kind'> {
  problems: Problems
  devOrigin: () => string | null
  /** Current preview URL, or null when nothing is loaded */
  currentUrl: () => string | null
  navigate: (url: string) => Promise<void>
  /**
   * Once a load is over, and the preview done waiting for an app whose server was restarting
   * (app-wait.ts): why the page isn't there, or null when it is
   */
  loaded: () => Promise<string | null>
  /**
   * On a canvas, where the only pages are its frames: opens the frame `url` names (on the
   * canvas's own address), or throws; where it landed. Absent in a project.
   */
  openFrame?: (url: URL) => Promise<string>
  logs: () => string
  /** The dev server's state in a few lines (`describeServer`) */
  serverStatus: () => string
  /** Gets the app running again, from the top, and waits to see; what happened */
  restartServer: () => Promise<string>
  /**
   * Starts the app with `input` from now on once the user approves it (null: what Gui
   * detects again), and waits to see; what happened
   */
  setStartCommand: (input: StartCommandInput | null) => Promise<string>
  /** preview_variations: shows the set's bar and version (variations.ts); what happened */
  variations: (input: VariationsInput) => Promise<string>
  website: WebsiteHost
  /** The phone in the web page's place; null while the preview is the page's. Absent: never one. */
  phone?: () => ShownPhone | null
  /** preview_device: switches between web and a phone, or reports the current target and simulator. */
  device?: (target?: PreviewTarget) => Promise<string>
  guides: GuidesHost
}

/** The user's ruler guides over the app's preview (guides.ts), for preview_guides. */
export interface GuidesHost {
  /** The project's guides, in page CSS pixels */
  list: () => RulerGuide[]
  /** The rulers are on, so the user sees them */
  shown: () => boolean
  /**
   * Adds and removes guides like the user's own, saved with them; adding turns the rulers on.
   * How many changed, and whether the rulers came on.
   */
  change: (change: GuidesChange) => {
    added: number
    removed: number
    full: boolean
    turnedOn: boolean
  }
}

export interface GuidesChange {
  add: RulerGuide[]
  remove: RulerGuide[]
}

interface LayoutMetrics {
  cssLayoutViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number }
  cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number }
  cssContentSize: { width: number; height: number }
}

interface Clip {
  x: number
  y: number
  width: number
  height: number
}

function withTimeout<T>(promise: Promise<T>, message: string, ms: number) {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** What preview_wait waits for: an element, text, either going away, or just time. */
export interface WaitOptions {
  selector?: string
  text?: string
  gone?: boolean
  /** How long to wait at most (or, with nothing to wait for, how long), in ms */
  ms?: number
}

/**
 * Resolves when `wc` next stops loading or moves within its page (history.pushState, a hash),
 * or after `ms`.
 */
function settled(wc: WebContents, ms: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      wc.off('did-stop-loading', done)
      wc.off('did-navigate-in-page', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    wc.on('did-stop-loading', done)
    wc.on('did-navigate-in-page', done)
  })
}

/** Resolves when `wc` next stops loading, or after `ms`. */
function stoppedLoading(wc: WebContents, ms: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      wc.off('did-stop-loading', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    wc.on('did-stop-loading', done)
  })
}

/**
 * About how long a walkthrough caption takes to read, and the pointer to land: at least its
 * glide (picker.ts STEP_GLIDE_MS) and a rest there (input-pace.ts DWELL_MS).
 */
const readingTime = (caption: string | null) =>
  caption ? Math.min(8000, 1400 + caption.length * 45) : 900

/**
 * What the agent can do with a page in the preview: read it, interact, point things out and
 * screenshot it. The user's app (PreviewTools) and a website the agent opened (website.ts).
 */
export class PageTools {
  readonly interactions: PreviewInteractions
  /** The same input with no pace of its own (`input`'s `atOnce`) */
  private readonly atOnce: PreviewInteractions
  /** Both, for what an agent isn't asked about (`input`'s `ownAppOnly`) */
  private readonly unasked: PreviewInteractions
  private readonly unaskedAtOnce: PreviewInteractions
  /** How many of the agent's inputs are reaching the page now (`input`) */
  private inputs = 0

  constructor(protected readonly page: PageDeps) {
    const { pointer } = page
    const pace: InputPace = {
      paced: () => pointer.paced(),
      move: (at, options) => this.meanwhile(() => pointer.move(at, options)),
      showAt: (at) => pointer.showAt?.(at),
      scroll: (ms) => pointer.scroll?.(ms),
      key: (label) => pointer.key(label),
      pause: (ms) => this.meanwhile(() => sleep(ms)),
    }
    const website = page.kind === 'website'
    const assertLoaded = () => this.assertLoaded()
    const interactions = (atOnce: boolean, unasked: boolean) =>
      new PreviewInteractions(
        page.inspector,
        page.viewScale,
        assertLoaded,
        atOnce ? { ...pace, paced: () => false } : pace,
        website,
        unasked,
      )
    this.interactions = interactions(false, false)
    this.atOnce = interactions(true, false)
    this.unasked = interactions(false, true)
    this.unaskedAtOnce = interactions(true, true)
  }

  /**
   * The agent's clicks, keys, typing and scrolling (`interactions`), marked as its own while
   * they reach the page (`inputting`), so Gui doesn't take them for the user's: its Esc doesn't
   * close a canvas frame, nor its click hide the chat. `atOnce`: scrolling and typing go at
   * once even while the user watches (preview_motion films what follows the input).
   * `ownAppOnly`: only on the user's own app, not a website, nor another site's frame in the app,
   * nor on what looks like it can't be taken back there (TO_ASK_ABOUT).
   */
  async input<T>(
    action: (interactions: PreviewInteractions) => Promise<T>,
    { atOnce = false, ownAppOnly = false } = {},
  ): Promise<T> {
    if (ownAppOnly && this.page.kind === 'website') throw new Error(NOT_OWN_APP)
    const paced = ownAppOnly ? this.unasked : this.interactions
    this.inputs++
    try {
      return await action(atOnce ? (ownAppOnly ? this.unaskedAtOnce : this.atOnce) : paced)
    } finally {
      this.inputs--
    }
  }

  /**
   * While the pointer glides, or between paced steps, what reaches the page is the user's.
   * It takes a moment: the page may have gone after, or the project with it.
   */
  private async meanwhile(wait: () => Promise<void>) {
    this.inputs--
    try {
      await wait()
    } finally {
      this.inputs++
    }
    this.assertLoaded()
  }

  /** The agent's input (`input`) is reaching the page right now */
  get inputting() {
    return this.inputs > 0
  }

  get kind() {
    return this.page.kind
  }

  /** The page's address now; empty once it closed (the user went back mid-tool) */
  url() {
    return this.page.wc.isDestroyed() ? '' : this.page.wc.getURL()
  }

  title() {
    return this.page.wc.isDestroyed() ? '' : this.page.wc.getTitle()
  }

  /** The page is there, but parts of it are still loading and may never come (page-arrival.ts). */
  unfinished() {
    return this.page.inspector.arrival.unfinished
  }

  /** What happened on the page since the last tool (a blocked form post), once; or null */
  takeNotice() {
    return this.page.notice?.() ?? null
  }

  /**
   * Reads the preview page snapshot and returns any Gui-level hint (such as Vite's 403
   * `allowedHosts` block when previewing a remote dev server over `*.ts.net`).
   */
  async snapshot(
    options: SnapshotOptions = {},
  ): Promise<{ snapshot: unknown; hint: string | null }> {
    const snapshot = await this.interactions.snapshot(options)
    const hint = viteAllowedHostsHint(snapshot, this.page.remoteOrigin?.() ?? null)
    return { snapshot, hint }
  }

  /**
   * Points the user at `selector` (scrolled into view) with `caption`, then waits about as
   * long as reading it takes, so a walkthrough goes at the user's pace.
   */
  async point(selector: string | undefined, caption: string | undefined) {
    this.assertLoaded()
    const node = selector ? await this.interactions.locate(selector) : null
    this.assertLoaded()
    const text = caption?.replace(/\s+/g, ' ').trim() || null
    if (!this.page.guide(node, text))
      return "Not shown: the user isn't looking at the preview right now (it's hidden, or they're in design mode)."
    await sleep(readingTime(text))
    this.assertLive()
    return text ? 'Shown, and the user has had time to read it.' : 'Shown.'
  }

  /**
   * Captures the preview as the user sees it, at the page's CSS size even when a device
   * frame draws it smaller. `width` checks a responsive layout: the preview resizes into
   * that viewport as the user's pick would (`atWidth`), or, where it can't, the width is
   * emulated for the capture alone. Runs alone so parallel calls don't fight over the
   * emulated width, and without our highlight overlay.
   */
  async screenshot(options: ScreenshotOptions): Promise<FramedScreenshot> {
    const shot = await this.take(options)
    const encoded = 'image' in shot ? encode(shot) : shot
    return options.fullResolution ? encoded : await withinBytes(encoded)
  }

  /**
   * `screenshot` for a thumbnail (thumbnail.ts): what's copied from the screen as it is, since
   * encoding all of it only to shrink it held every window up.
   */
  async picture(
    options: ScreenshotOptions,
  ): Promise<{ picture: NativeImage | Screenshot; area: Rect }> {
    const shot = await this.take(options)
    return { picture: 'image' in shot ? shot.image : await withinBytes(shot), area: shot.area }
  }

  private async take(options: ScreenshotOptions): Promise<FramedScreenshot | Copied> {
    this.assertLoaded()
    const { wc, inspector } = this.page
    // An edit that just landed can reload the page (Astro, or HMR giving up); mid-reload
    // it's blank, so wait for the new page to load and paint. Not for parts that may never come.
    const loaded = () =>
      inspector.arrival.orLate(stoppedLoading(wc, RELOAD_TIMEOUT_MS), RELOAD_TIMEOUT_MS)
    if (wc.isLoading() && !inspector.arrival.late) {
      await loaded()
      if (!inspector.arrival.late) await sleep(300)
      this.assertLoaded()
    }
    const width = options.width ? Math.round(Math.min(Math.max(options.width, 240), 3840)) : null
    const once = () =>
      inspector.exclusive((session) =>
        session.withoutHighlight(async () => {
          this.assertLoaded()
          const unfinished = this.unfinished()
          return { ...(await this.capture(session, options, width)), unfinished }
        }),
      )
    // A reload under the capture (hot reload giving up, the agent's own preview_reload): once
    // the new page has loaded, again.
    const shoot = () =>
      once().catch(async (error: unknown) => {
        if (!(error instanceof CaptureInterrupted)) throw error
        if (wc.isLoading()) await loaded()
        await sleep(300)
        return once()
      })
    const shot = await (width && this.page.atWidth ? this.page.atWidth(width, shoot) : shoot())
    this.assertLive()
    return shot
  }

  /**
   * Computed styles, box, and source location for the first element matching `selector`, as
   * the agent reads it: its box in page CSS pixels, nothing it can't use.
   */
  async inspect(
    selector: string,
    forced: ForcedState[] = [],
    options: { includeHtml?: boolean } = {},
  ): Promise<InspectedElement> {
    this.assertLoaded()
    const backendNodeId = await this.page.inspector.querySelector(selector)
    this.assertLoaded()
    const element = await this.page.inspectNode(backendNodeId)
    this.assertLoaded()
    const [pageBox, details] = await Promise.all([
      this.pageBox(backendNodeId),
      typeof this.page.inspector.designDetails === 'function'
        ? this.page.inspector
            .designDetails(backendNodeId, element.styles, element.text.trim().length > 0)
            .catch(() => ({}))
        : Promise.resolve({}),
    ])
    this.assertLoaded()
    const states: InspectedElement['states'] = {}
    for (const state of forced) {
      const styles = await this.page.inspector.stateStyles(backendNodeId, state)
      this.assertLoaded()
      states[state] = changedStyles(element.styles, styles)
    }
    return {
      url: element.url,
      viewport: element.viewport,
      tag: element.tag,
      ...(element.selector !== element.tag ? { selector: element.selector } : {}),
      ...(element.text ? { text: element.text } : {}),
      ...(Object.keys(element.attributes).length ? { attributes: element.attributes } : {}),
      ...(options.includeHtml !== false ? { outerHTML: element.outerHTML } : {}),
      pageBox,
      styles: element.styles,
      ...details,
      ...(element.componentStack.length ? { componentStack: element.componentStack } : {}),
      ...(element.source ? { source: element.source } : {}),
      ...(forced.length ? { states } : {}),
    }
  }

  /**
   * preview_wait: until `selector` and/or `text` shows (or, `gone`, stops showing), up to
   * `ms`; with neither, just `ms`. What happened, in a line.
   */
  async wait({ selector, text, gone = false, ms }: WaitOptions): Promise<string> {
    this.assertLoaded()
    const started = Date.now()
    if (selector === undefined && text === undefined) {
      const wait = Math.min(ms ?? 1000, MAX_WAIT_MS)
      await sleep(wait)
      this.assertLive()
      return `Waited ${wait}ms.`
    }
    const limit = Math.min(ms ?? 5000, MAX_WAIT_MS)
    const what = [
      selector !== undefined ? `\`${selector}\`` : null,
      text !== undefined ? JSON.stringify(text) : null,
    ]
      .filter(Boolean)
      .join(' with ')
    for (;;) {
      const present = await this.interactions.present(selector, text)
      const waited = Date.now() - started
      if (present !== null && present !== gone)
        return `${what} ${gone ? 'went away' : 'showed'} after ${waited}ms.`
      if (waited >= limit)
        return `${what} ${gone ? 'still showed' : "didn't show"} after ${limit}ms.`
      await sleep(Math.min(WAIT_POLL_MS, limit - waited))
      this.assertLoaded()
    }
  }

  /**
   * preview_back: the page before this one in the preview's history, when it's one these tools
   * may act on (the app at its own address, or the website); where it is after.
   */
  async back() {
    this.assertLoaded()
    const { wc } = this.page
    const history = wc.navigationHistory
    const index = history.getActiveIndex()
    const previous = index > 0 ? history.getEntryAtIndex(index - 1) : null
    if (!previous || this.refusal(previous.url))
      throw new Error(
        this.page.kind === 'website'
          ? 'Nothing earlier on this website to go back to.'
          : "Nothing earlier in the user's app to go back to.",
      )
    await this.page.inspector.arrival.next(() => {
      const moved = settled(wc, NAVIGATION_TIMEOUT_MS)
      history.goBack()
      return moved
    }, NAVIGATION_TIMEOUT_MS)
    // An in-page move renders after the event; a load paints after it stops.
    await sleep(300)
    this.assertLive()
    return { url: this.url(), loading: !wc.isDestroyed() && wc.isLoading() }
  }

  /** Reloads the page; where it is after, and whether it (or parts of it) is still loading. */
  async reload() {
    this.assertLoaded()
    const { wc } = this.page
    await this.page.inspector.arrival.next(() => {
      const loaded = stoppedLoading(wc, RELOAD_TIMEOUT_MS)
      if (this.page.reload) this.page.reload()
      else wc.reload()
      return loaded
    }, RELOAD_TIMEOUT_MS)
    this.assertLive()
    return {
      url: wc.isDestroyed() ? '' : wc.getURL(),
      loading: !wc.isDestroyed() && wc.isLoading(),
    }
  }

  /** The element's border box, in page CSS pixels: its viewport box and the scroll read together. */
  private pageBox(backendNodeId: number) {
    return this.page.inspector.exclusive(async () => {
      this.assertLoaded()
      const [{ model }, metrics] = await Promise.all([
        this.cmd<{ model: { border: number[] } }>('DOM.getBoxModel', { backendNodeId }).catch(
          () => ({ model: { border: [0, 0, 0, 0, 0, 0, 0, 0] } }),
        ),
        this.cmd<LayoutMetrics>('Page.getLayoutMetrics'),
      ])
      const xs = [model.border[0], model.border[2], model.border[4], model.border[6]]
      const ys = [model.border[1], model.border[3], model.border[5], model.border[7]]
      const x = Math.min(...xs)
      const y = Math.min(...ys)
      const box = viewportRectFrom({
        x,
        y,
        width: Math.max(...xs) - x,
        height: Math.max(...ys) - y,
      })
      const { pageX, pageY } = metrics.cssVisualViewport
      const page = pageRectFromViewport(box, pagePoint(pageX, pageY))
      // Whole pixels read as well and cost fewer tokens.
      return pageRectFromViewport(
        viewportRectFrom({
          x: Math.round(page.x),
          y: Math.round(page.y),
          width: Math.round(page.width),
          height: Math.round(page.height),
        }),
        pagePoint(0, 0),
      )
    })
  }

  /** The project these tools belong to is still the one open. */
  protected assertLive() {
    if (this.page.live && !this.page.live())
      throw new Error('The project was closed or replaced in this tab; nothing more was done.')
  }

  /**
   * The app's tools only ever act on the user's own app at its own origin, never a page it
   * linked to (even one on this machine); a website's only on a public web page, never this
   * machine. Checked before and after each step that waits.
   */
  protected assertLoaded() {
    this.assertLive()
    const url = this.url()
    if (!url) throw new Error('The preview has no page loaded yet')
    const refused = this.refusal(url)
    if (refused) throw new Error(refused)
  }

  /** Why these tools mustn't act on a page at `url`, or null when they may. */
  private refusal(url: string): string | null {
    if (this.page.kind === 'website')
      return !/^https?:/i.test(url) || isLoopback(url) ? 'The website has no page open' : null
    const remoteOrigin = this.page.remoteOrigin?.() ?? null
    const elsewhere =
      this.page.elsewhere ??
      (remoteOrigin
        ? 'The preview is not showing the approved remote dev server'
        : 'The preview is not showing the local dev server')
    if (!isAllowedAppUrl(url, remoteOrigin, this.page.ownNames?.())) return elsewhere
    const origins = this.page.origins?.()
    if (!origins) return null
    if (remoteOrigin || !this.page.loopbackAliases?.())
      return origins.includes(new URL(url).origin) ? null : elsewhere
    return origins.some((origin) => sameLoopbackOrigin(url, origin)) ? null : elsewhere
  }

  /** Runs inside the inspector's lock; must only use `session` for node lookups. */
  private async capture(
    session: InspectorSession,
    options: ScreenshotOptions,
    width: number | null,
  ): Promise<FramedScreenshot | Copied> {
    const initial = await this.cmd<LayoutMetrics>('Page.getLayoutMetrics')
    // None when the preview resized into a viewport that wide (`atWidth`).
    const emulated = width !== null && this.page.shownWidth?.() !== width ? width : null
    const emulatedScheme = options.colorScheme ?? null
    let scrolled = false
    /** Where the page in a device frame was right before Chromium's capture, which may move it */
    let placed: LayoutMetrics | null = null
    let restoreScrollers: (() => Promise<void>) | null = null
    try {
      // Inside the try: an override that times out may still apply, and must be cleared.
      if (emulatedScheme) {
        await this.cmd('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: emulatedScheme }],
        })
        // Let media-query listeners and styles paint when width emulation isn't already waiting.
        if (!emulated) await sleep(120)
      }
      if (emulated) await this.emulateWidth(emulated, initial.cssLayoutViewport.clientHeight)
      const metrics = emulated ? await this.cmd<LayoutMetrics>('Page.getLayoutMetrics') : initial
      const viewportWidth = metrics.cssLayoutViewport.clientWidth
      const dpr = await this.devicePixelRatio()
      const maxHeight = options.fullResolution
        ? Math.floor(MAX_CAPTURE_PIXELS / dpr)
        : MAX_FULL_PAGE_HEIGHT
      let clip: Clip
      let inner: InnerScroll | null = null
      let visible = visibleRect(metrics)
      if (options.selector) {
        const backendNodeId = await session.querySelector(options.selector)
        const initialModel = await this.cmd<{ model: { border: number[] } }>('DOM.getBoxModel', {
          backendNodeId,
        }).catch(() => null)
        let element = initialModel
          ? borderBox(initialModel.model.border, metrics.cssVisualViewport)
          : null
        const needsScroll =
          !element ||
          element.width <= 0 ||
          element.height <= 0 ||
          (await this.clippedByScroller(backendNodeId).catch(() => false))
        if (needsScroll) {
          restoreScrollers = await this.saveScroll(backendNodeId).catch(() => null)
          scrolled = true
          await this.cmd('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => undefined)
          const fresh = await this.cmd<LayoutMetrics>('Page.getLayoutMetrics')
          visible = visibleRect(fresh)
          const { model } = await this.cmd<{ model: { border: number[] } }>('DOM.getBoxModel', {
            backendNodeId,
          }).catch(() => {
            throw new Error(`${options.selector} isn't rendered (it has no layout box)`)
          })
          element = borderBox(model.border, fresh.cssVisualViewport)
        }
        if (!element) throw new Error(`${options.selector} isn't rendered (it has no layout box)`)
        clip = options.matching ? matchingArea(options.matching, element) : around(element, 16)
      } else if (options.area) {
        const page = { x: 0, y: 0, ...metrics.cssContentSize }
        clip = options.fallbackToVisible && !contains(page, options.area) ? visible : options.area
      } else if (options.fullPage) {
        const { wc, inspector, covered } = this.page
        const woke = covered && (await wakeUnseen({ wc, inspector, covered }, maxHeight))
        // Images that came in may have made it taller.
        const { cssContentSize } = woke
          ? await this.cmd<LayoutMetrics>('Page.getLayoutMetrics')
          : metrics
        clip = { x: 0, y: 0, ...cssContentSize }
        inner = await innerScroll(inspector)
      } else {
        clip = visible
      }
      // A tall element is cut like a full page: past this, the image is too squeezed to read
      // (or, at full resolution, the compositor repeats the page).
      const fullHeight = clip.height
      if (!options.area && clip.height > maxHeight) clip = { ...clip, height: maxHeight }
      const scale = options.fullResolution
        ? 1
        : Math.min(1, MAX_IMAGE_WIDTH / (clip.width * dpr), MAX_IMAGE_HEIGHT / (clip.height * dpr))
      const jpeg = !options.fullResolution && options.fullPage === true && !options.selector
      // What's in sight is copied as the user sees it; only the rest is drawn for the capture.
      const shown = emulated
        ? null
        : await this.captureShown(clip, visible, scale, dpr, {
            exact: options.fullResolution === true,
          })
      if (shown)
        return {
          ...shown,
          jpeg,
          viewportWidth,
          cutAt: clip.height < fullHeight ? Math.round(clip.height) : null,
          fullHeight,
          inner,
        }
      // A device frame is made as tall as the page for it, and what's as tall as the frame
      // (`100vh`) with it: half-way down, the page came back somewhere else. Without a frame it
      // stays, and putting it back would cut short a scroll of the user's.
      if (options.fullPage && this.page.shownWidth?.())
        placed = await this.cmd<LayoutMetrics>('Page.getLayoutMetrics')
      const { data } = await this.page.inspector.captureScreenshot({
        format: jpeg ? 'jpeg' : 'png',
        quality: jpeg ? 80 : undefined,
        clip: { ...clip, scale },
        // Off-screen parts come back blank without it, but it resizes the view for the
        // capture, which can reflow `vh` layouts; only when the clip leaves the viewport.
        // (An emulated viewport larger than the view, or drawn smaller in a device frame,
        // isn't cropped: Chromium sizes the surface to the clip for the capture.)
        captureBeyondViewport: !contains(visible, clip),
        fromSurface: true,
      })
      return {
        data,
        mimeType: jpeg ? 'image/jpeg' : 'image/png',
        width: Math.round(clip.width * scale * dpr),
        height: Math.round(clip.height * scale * dpr),
        viewportWidth,
        area: clip,
        cutAt: clip.height < fullHeight ? Math.round(clip.height) : null,
        fullHeight,
        inner,
      }
    } finally {
      // Nested scrollers first, in the layout their offsets were recorded in.
      await restoreScrollers?.().catch(() => undefined)
      if (emulatedScheme) {
        await this.cmd('Emulation.setEmulatedMedia', { features: [] }).catch(() => undefined)
      }
      if (emulated) await this.page.restoreViewport().catch(() => undefined)
      const place = emulated || scrolled ? initial : placed
      if (place) await this.restoreWindowScroll(place).catch(() => undefined)
    }
  }

  /**
   * `clip` copied from the frame on screen, at `scale` × `dpr` image pixels per CSS pixel at
   * most, rather than drawn again for the capture, which flashes the preview (page-capture.ts).
   * Null when a copy can't stand in: the preview isn't in sight, nor all of `clip`, or a device
   * frame draws the page smaller than wanted: under an image pixel a CSS pixel, short of the
   * detail asked for, or at all when `exact` (the user's own screenshot, at the page's size).
   */
  private async captureShown(
    clip: Clip,
    visible: Clip,
    scale: number,
    dpr: number,
    { exact }: { exact: boolean },
  ) {
    const { wc, inspector } = this.page
    const viewScale = this.page.viewScale()
    if (!onScreen(wc) || !contains(visible, clip)) return null
    const wanted = exact ? scale * dpr : Math.min(scale * dpr, 1)
    if (viewScale * dpr < wanted - 1e-6) return null
    if (!(await drawnAgain(inspector))) return null
    const scroll = pagePoint(visible.x, visible.y)
    const copy = await copyShown(
      wc,
      viewportRectFromPage(pageRectFrom(clip), scroll),
      visible,
      viewScale,
    )
    if (!copy) return null
    // With the detail asked for, the size Chromium would have made it; drawn coarser than that
    // (a small device frame), as drawn. Of `clip` either way, to the nearest pixel of the view.
    const full = {
      width: Math.max(1, Math.round(clip.width * scale * dpr)),
      height: Math.max(1, Math.round(clip.height * scale * dpr)),
    }
    const size = copy.getSize()
    const image =
      size.width < full.width || (size.width === full.width && size.height === full.height)
        ? copy
        : copy.resize({ ...full, quality: 'best' })
    const { width, height } = image.getSize()
    return {
      image,
      width,
      height,
      area: { x: clip.x, y: clip.y, width: clip.width, height: clip.height },
    }
  }

  /** In the user's view as it is, drawn at their device frame's scale (see viewport.ts). */
  private async emulateWidth(width: number, height: number) {
    await this.cmd('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 0,
      mobile: width < 768,
      scale: this.page.viewScale(),
      dontSetVisibleSize: true,
    })
    await sleep(SETTLE_MS)
  }

  /** Whether a nested overflow container clips the element, so it must scroll inside it first. */
  private async clippedByScroller(backendNodeId: number): Promise<boolean> {
    const { object } = await this.cmd<{ object: { objectId: string } }>('DOM.resolveNode', {
      backendNodeId,
    })
    try {
      const { result, exceptionDetails } = await this.cmd<{
        result: { value?: unknown }
        exceptionDetails?: unknown
      }>('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: CLIPPED_BY_SCROLLER,
        returnByValue: true,
      })
      return !exceptionDetails && result.value === true
    } finally {
      void this.cmd('Runtime.releaseObject', { objectId: object.objectId }).catch(() => undefined)
    }
  }

  /** Lets the agent's capture scroll an element into view without moving the user's page. */
  private async saveScroll(backendNodeId: number) {
    const { object } = await this.cmd<{ object: { objectId: string } }>('DOM.resolveNode', {
      backendNodeId,
    })
    try {
      const { result } = await this.cmd<{ result: { objectId?: string } }>(
        'Runtime.callFunctionOn',
        { objectId: object.objectId, functionDeclaration: SAVE_SCROLL },
      )
      const restore = result.objectId
      if (!restore) return null
      return async () => {
        try {
          await this.cmd('Runtime.callFunctionOn', {
            objectId: restore,
            functionDeclaration: 'function () { this() }',
          })
        } finally {
          void this.cmd('Runtime.releaseObject', { objectId: restore }).catch(() => undefined)
        }
      }
    } finally {
      void this.cmd('Runtime.releaseObject', { objectId: object.objectId }).catch(() => undefined)
    }
  }

  /** The page scroll as it was before the capture; emulation can clamp it, scrolling moves it. */
  private async restoreWindowScroll(before: LayoutMetrics) {
    let now = await this.cmd<LayoutMetrics>('Page.getLayoutMetrics')
    for (
      let waited = 0;
      waited < RESIZE_WAIT_MS &&
      now.cssLayoutViewport.clientWidth !== before.cssLayoutViewport.clientWidth;
      waited += 50
    ) {
      await sleep(50)
      now = await this.cmd<LayoutMetrics>('Page.getLayoutMetrics')
    }
    const { pageX, pageY } = before.cssLayoutViewport
    if (
      Math.abs(now.cssLayoutViewport.pageX - pageX) < 1 &&
      Math.abs(now.cssLayoutViewport.pageY - pageY) < 1
    ) {
      return
    }
    await this.cmd('Runtime.evaluate', {
      expression: `scrollTo({ left: ${Number(pageX)}, top: ${Number(pageY)}, behavior: 'instant' })`,
    })
  }

  private async devicePixelRatio() {
    const { result } = await this.cmd<{ result: { value: unknown } }>('Runtime.evaluate', {
      expression: 'devicePixelRatio',
      returnByValue: true,
    })
    const value = Number(result.value)
    return Number.isFinite(value) && value > 0 && value <= 4 ? value : 1
  }

  /** Inspector bounds every CDP command. */
  private cmd<T = unknown>(method: string, params?: Record<string, unknown>) {
    return this.page.inspector.command<T>(method, params)
  }
}

/**
 * A screenshot the agent can take in: one past MAX_AGENT_IMAGE_BYTES (a detailed page at a
 * high pixel ratio) is encoded again as a JPEG, smaller if it must be.
 */
export async function withinBytes<T extends Screenshot>(
  shot: T,
  decode: (data: Buffer) => DecodedImage | Promise<DecodedImage> = async (data) =>
    (await import('electron')).nativeImage.createFromBuffer(data),
): Promise<T> {
  if (base64Bytes(shot.data) <= MAX_AGENT_IMAGE_BYTES) return shot
  const image = await decode(Buffer.from(shot.data, 'base64'))
  if (image.isEmpty()) return shot
  const encoded = encodeWithin(image, { png: false })
  return {
    ...shot,
    data: encoded.data.toString('base64'),
    mimeType: encoded.mimeType,
    width: encoded.width,
    height: encoded.height,
  }
}

export const VITE_ALLOWED_HOSTS_HINT =
  "Hint: Vite blocked this *.ts.net Host header. Add '.ts.net' to server.allowedHosts in vite.config/astro.config, or open the dev server by its Tailscale IP (http://100.x.x.x:<port>)."

/**
 * Detects Vite's 403 host-header block page on remote previews so `preview_snapshot` can
 * append a concise remediation hint for the agent.
 */
export function viteAllowedHostsHint(
  snapshot: unknown,
  remoteOrigin: string | null,
): string | null {
  if (!remoteOrigin || !snapshot || typeof snapshot !== 'object') return null
  const text = (snapshot as { text?: unknown }).text
  if (typeof text !== 'string') return null
  return text.includes('Blocked request. This host') && text.includes('allowedHosts')
    ? VITE_ALLOWED_HOSTS_HINT
    : null
}

/**
 * The styles that differ in a forced state from the element's own: changed or added, and
 * those that went back to their default ("initial"), which `styles` leaves out.
 */
export function changedStyles(base: Record<string, string>, state: Record<string, string>) {
  const changed: Record<string, string> = {}
  for (const key of new Set([...Object.keys(base), ...Object.keys(state)])) {
    if (base[key] !== state[key]) changed[key] = state[key] ?? 'initial'
  }
  return changed
}

/** Converts a CDP `DOM.getBoxModel` border quad into document (page) CSS pixels. */
function borderBox(border: number[], viewport: { pageX: number; pageY: number }): Clip {
  const xs = [border[0], border[2], border[4], border[6]]
  const ys = [border[1], border[3], border[5], border[7]]
  const minX = Math.min(...xs)
  const minY = Math.min(...ys)
  return {
    x: minX + viewport.pageX,
    y: minY + viewport.pageY,
    width: Math.max(...xs) - minX,
    height: Math.max(...ys) - minY,
  }
}

/** The part of the page currently on screen, in page coordinates. */
function visibleRect(metrics: LayoutMetrics): Clip {
  const { pageX, pageY, clientWidth, clientHeight } = metrics.cssVisualViewport
  return { x: pageX, y: pageY, width: clientWidth, height: clientHeight }
}

function contains(outer: Clip, inner: Clip) {
  return (
    inner.x >= outer.x - 1 &&
    inner.y >= outer.y - 1 &&
    inner.x + inner.width <= outer.x + outer.width + 1 &&
    inner.y + inner.height <= outer.y + outer.height + 1
  )
}

/** The element with `pad` around it; the page has nothing above or left of its origin. */
function around(element: Clip, pad: number): Clip {
  return {
    x: Math.max(0, element.x - pad),
    y: Math.max(0, element.y - pad),
    width: element.width + pad * 2,
    height: element.height + pad * 2,
  }
}

function union(a: Clip, b: Clip): Clip {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  const right = Math.max(a.x + a.width, b.x + b.width)
  const bottom = Math.max(a.y + a.height, b.y + b.height)
  return { x, y, width: right - x, height: bottom - y }
}

const area = (clip: Clip) => clip.width * clip.height

/**
 * Where to capture `element` so the image lines up with an earlier crop of it (`before`,
 * the inspector's pick crop). The same size: the same area, moved with the element, so a
 * layout shift around it doesn't show as a change. Resized: the area both the old crop and
 * the new box (with the crop's margin) cover, where it changed in place. Moved far as well
 * as resized, that area would mostly be page, so the element is framed on its own.
 */
export function matchingArea(before: { area: Rect; element: Rect }, element: Clip): Clip {
  const sameSize =
    Math.abs(element.width - before.element.width) <= 1 &&
    Math.abs(element.height - before.element.height) <= 1
  if (sameSize) {
    const dx = element.x - before.element.x
    const dy = element.y - before.element.y
    return {
      ...before.area,
      x: Math.max(0, before.area.x + dx),
      y: Math.max(0, before.area.y + dy),
    }
  }
  const framed = around(element, CROP_MARGIN)
  const both = union(before.area, framed)
  return area(both) > 4 * Math.max(area(before.area), area(framed)) ? framed : both
}

/**
 * The agent's preview tools: the user's app (its page, console, dev server), and the website it
 * opened in the preview instead, when it has (`shown`).
 */
export class PreviewTools extends PageTools {
  private readonly phoneTools: PhoneTools

  constructor(private readonly deps: PreviewToolsDeps) {
    super({ ...deps, kind: 'app' })
    this.phoneTools = new PhoneTools(
      () => deps.phone?.() ?? null,
      () => this.assertLive(),
    )
  }

  /** The phone the preview shows, and what works there; null while it shows a page. */
  phone(): PhoneTools | null {
    this.assertLive()
    return this.deps.phone?.() ? this.phoneTools : null
  }

  /** preview_device: switches between web and a phone, or reports the current device and simulator. */
  async device(target?: PreviewTarget): Promise<string> {
    this.assertLive()
    if (!this.deps.device) throw new Error('Switching preview devices is not available here.')
    const outcome = await this.deps.device(target)
    this.assertLive()
    return outcome
  }

  /** With a phone in its place, the page is out of sight: nothing acts on it or reads it. */
  private assertOnPage() {
    this.assertLive()
    const phone = this.deps.phone?.()
    if (phone) throw new Error(phoneRefusal(phone.name))
  }

  protected override assertLoaded() {
    this.assertOnPage()
    super.assertLoaded()
  }

  /**
   * The page the page tools act on: the website showing in the preview, or the app. Once,
   * after the user went back to their app themselves, it says so rather than act on the app.
   * None on a phone.
   */
  shown(): PageTools {
    this.assertOnPage()
    const closed = this.deps.website.takeClosedNote()
    if (closed) throw new Error(closed)
    return this.deps.website.shown() ?? this
  }

  /**
   * preview_navigate: a path, or an address on the app (on a canvas, a frame's page), closing
   * any website. Where the preview ended up. On a phone the page opens there. Websites open
   * with `openWebsite`, which asks.
   */
  async navigate(input: string): Promise<string> {
    const phone = this.phone()
    const remote = Boolean(this.deps.remoteOrigin?.())
    const target = navigationTarget(input, this.deps.devOrigin(), {
      matchLoopbackAliases: !remote && Boolean(this.deps.loopbackAliases?.()),
      currentUrl: this.deps.currentUrl(),
    })
    if (target.kind === 'website')
      throw new Error(
        // Not every agent can open websites (`opensWebsites`), so this doesn't say how.
        this.deps.openFrame
          ? "That isn't a page of this canvas: open a frame with canvas_open_frame."
          : "That isn't the user's app: preview_navigate opens only its pages.",
      )
    const { url } = target
    if (phone) return phone.open(url.toString())
    this.deps.website.close()
    const { openFrame } = this.deps
    if (openFrame) {
      const opened = await withTimeout(
        openFrame(url),
        `${url} didn't finish loading within ${NAVIGATION_TIMEOUT_MS / 1000}s`,
        NAVIGATION_TIMEOUT_MS,
      )
      this.assertLive()
      return opened
    }
    const failed = await withTimeout(
      this.page.inspector.arrival
        .next(() => this.deps.navigate(url.toString()), NAVIGATION_TIMEOUT_MS)
        .then(() => this.deps.loaded()),
      remote
        ? `${url} didn't finish loading within ${NAVIGATION_TIMEOUT_MS / 1000}s; verify the remote dev server is reachable`
        : `${url} didn't finish loading within ${NAVIGATION_TIMEOUT_MS / 1000}s; it may still be compiling (check dev_server_logs)`,
      NAVIGATION_TIMEOUT_MS,
    )
    this.assertLive()
    if (failed) throw new Error(failed)
    await sleep(300)
    this.assertLive()
    return this.deps.currentUrl() ?? url.toString()
  }

  /** As a page's, and for an app whose server is restarting it waits, as the preview does. */
  override async reload() {
    const reloaded = await super.reload()
    if (reloaded.loading && !this.unfinished()) return reloaded
    const failed = await withTimeout(
      this.deps.loaded(),
      `${reloaded.url} didn't finish loading within ${NAVIGATION_TIMEOUT_MS / 1000}s; it may still be compiling (check dev_server_logs)`,
      NAVIGATION_TIMEOUT_MS,
    )
    this.assertLive()
    if (failed) throw new Error(failed)
    const { wc } = this.deps
    return {
      url: wc.isDestroyed() ? '' : wc.getURL(),
      loading: !wc.isDestroyed() && wc.isLoading(),
    }
  }

  /**
   * preview_open_website: a full http(s) address elsewhere, in its own signed-out session over
   * the app. Where it landed.
   */
  async openWebsite(input: string): Promise<string> {
    this.assertOnPage()
    if (!/^https?:\/\//i.test(input.trim()))
      throw new Error("Pass a website's full address, starting with https://.")
    const target = navigationTarget(input, this.deps.devOrigin(), {
      matchLoopbackAliases: !this.deps.remoteOrigin?.() && Boolean(this.deps.loopbackAliases?.()),
      currentUrl: this.deps.currentUrl(),
    })
    if (target.kind === 'app')
      throw new Error("That's the user's app. Open its pages with preview_navigate.")
    const opened = await this.deps.website.open(target.url)
    this.assertLive()
    return opened
  }

  console() {
    this.assertOnPage()
    return {
      url: this.deps.currentUrl(),
      messages: this.deps.problems.recentConsole(),
      problems: this.deps.problems.list(),
    }
  }

  serverStatus() {
    this.assertLive()
    return this.deps.serverStatus()
  }

  async restartServer() {
    this.assertLive()
    const outcome = await this.deps.restartServer()
    this.assertLive()
    return outcome
  }

  async setStartCommand(input: StartCommandInput | null) {
    this.assertLive()
    const outcome = await this.deps.setStartCommand(input)
    this.assertLive()
    return outcome
  }

  variations(input: VariationsInput) {
    this.assertOnPage()
    return this.deps.variations(input)
  }

  /**
   * preview_guides: changes the user's guides as asked, then reads them with the element edges
   * that nearly line up with them. On the user's app only.
   */
  async guides(change: GuidesChange) {
    this.assertLoaded()
    const lines: string[] = []
    if (change.add.length || change.remove.length) {
      const { added, removed, full, turnedOn } = this.deps.guides.change(change)
      const done = [added ? `added ${added}` : null, removed ? `removed ${removed}` : null].filter(
        Boolean,
      )
      lines.push(done.length ? `Guides ${done.join(' and ')}.` : 'No guide changed.')
      if (full) lines.push("Some weren't added: the project has as many guides as it keeps.")
      if (turnedOn) {
        lines.push('The rulers were off; they are on now, so the user sees the guides.')
        // The page moves over for the rulers, which can reflow it.
        await sleep(SETTLE_MS)
        this.assertLoaded()
      }
    }
    const guides = this.deps.guides.list()
    if (!guides.length) {
      lines.push(
        `The project has no guides. Pass \`add\` to place some, or ask the user to drag them out of the rulers (View → Rulers, ${shortcutText('rulers')}).`,
      )
      return lines.join('\n')
    }
    if (!this.deps.guides.shown())
      lines.push("The rulers are off, so the user doesn't see these guides now.")
    const measured = await this.interactions.boxes()
    this.assertLive()
    const scroll = pagePoint(measured.scroll.x, measured.scroll.y)
    const boxes = measured.boxes.map(({ selector, label, ...rect }) => ({
      selector,
      label,
      rect: pageRectFromViewport(viewportRectFrom(rect), scroll),
    }))
    lines.push(describeAlignment(guides, alignGuides(guides, boxes), measured))
    return lines.join('\n')
  }

  /**
   * preview_motion: plays motion in the app and films it (preview-motion.ts, loaded when used:
   * it needs Electron's images, which the unit tests run without).
   */
  async motion(request: MotionRequest, ownAppOnly = false) {
    const plan = planMotion(request)
    const { filmMotion } = await import('./preview-motion')
    return filmMotion(
      {
        wc: this.deps.wc,
        inspector: this.deps.inspector,
        viewScale: () => this.deps.viewScale(),
        assertLoaded: () => this.assertLoaded(),
        input: (action) => this.input(action, { atOnce: true, ownAppOnly }),
      },
      plan,
    )
  }

  /** The dev server's last `lines` lines, cut to fit (logTail). */
  logs(lines: number) {
    this.assertLive()
    return logTail(this.deps.logs(), lines)
  }
}
