import { type Event, type Input, nativeTheme, WebContentsView } from 'electron'
import { bounded } from '../shared/bounded'
import { THIS_COMPUTER } from '../shared/platform'
import { SURFACE } from '../shared/theme'
import type { ElementContext } from '../shared/types'
import { Inspector } from './inspector'
import { Picker } from './picker'
import type { AgentPointer } from './preview-interactions'
import { PageTools } from './preview-tools'
import { fenceUntrusted } from './prompt'
import { ViewportEmulation } from './viewport'
import {
  closePage,
  giveBackWebSession,
  guardPage,
  isPublicWebsite,
  isWeb,
  LOCAL_ADDRESS,
  takeWebSession,
  type WebSession,
} from './web-session'
import { within } from './within'

/**
 * A website the agent opened in the preview, to use it like a user and report how it works
 * ("how does linear.app do onboarding?"). It shows in the preview's place, over the user's app,
 * with the agent's pointer and captions drawn by an overlay of its own (picker.ts), and the
 * same page tools as the app (`tools`).
 *
 * It never shares the user's sign-ins: it runs in an in-memory session apart from the
 * preview's and from anything the user signed into in Gui, locked down as canvas captures are
 * (web-session.ts: public addresses only, no permissions, downloads or form posts). That
 * session is wiped before it's used and again when the website closes. New windows open in the
 * same view; other schemes (file:, chrome:, app protocols) are refused.
 *
 * Its dialogs never wait on anyone nor show over Gui: alert gets OK, confirm Cancel, and
 * "Leave site?" leaves (Electron has no prompt: it throws). The agent hears what they said with
 * its next page tool.
 */

/** A slow site still shows as it is once this passes; the agent can look at what loaded. */
const LOAD_TIMEOUT_MS = 30_000
/** Late layout after a load: client-side routing, fonts, a cookie banner. */
const SETTLE_MS = 400
const BLOCKED_NOTICE = `Gui stopped that page from loading, and the website stayed where it was: a website can't send a form from the preview, nor open an address on ${THIS_COMPUTER} or the local network. Nothing was sent.`

/** Dialogs kept for the agent's next page tool, the latest, and how much of what each said */
const MAX_DIALOGS = 5
const MAX_DIALOG_TEXT = 300
/** What Gui answered for each kind of dialog (CDP's Page.DialogType) */
const DIALOG_ANSWERS: Record<string, string> = {
  alert: 'OK',
  confirm: 'Cancel',
  beforeunload: 'Leave',
}

/** An attribute that holds what's in a field, or a copy: `value`, `data-value`, `aria-valuetext` */
const HOLDS_VALUE = /value/i
/** Each opening tag, to its own `>`; a comment, script or style whole, for the quotes in it. */
const TAGS = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>|<[a-z](?:"[^"]*"|'[^']*'|[^"'>])*>/gi
const ATTRIBUTES = /(\s[^\s"'<>/=]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/g
const TEXTAREA_TEXT = /(<textarea\b(?:"[^"]*"|'[^']*'|[^"'>])*>)[^<]+/gi

/** Whole HTML without what's in its fields: once it's cut short, where a value ends is lost. */
const withoutValues = (html: string) =>
  html
    .replace(TAGS, (tag) =>
      tag.replace(ATTRIBUTES, (attribute, name) =>
        HOLDS_VALUE.test(name) ? `${name}="…"` : attribute,
      ),
    )
    .replace(TEXTAREA_TEXT, '$1…')

/**
 * On a website, inspect never shows what's in a field: a controlled field's `value`
 * attribute follows what was typed, the user's sign-in included. Its styles and markup only:
 * a website's source isn't the user's to look up.
 */
export async function inspectWebsite(inspector: Inspector, node: number): Promise<ElementContext> {
  const element = await inspector.inspect(node, null, null, {
    screenshot: false,
    redact: withoutValues,
  })
  const shown = Object.entries(element.attributes).filter(([name]) => !HOLDS_VALUE.test(name))
  return { ...element, attributes: Object.fromEntries(shown) }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface WebsiteHooks {
  /** A walkthrough step on `picker` (the website's overlay); whether the user can see it */
  guide: (picker: Picker, node: number | null, caption: string | null) => boolean
  /** The agent's pointer over `picker` (the website's overlay), which its input follows */
  pointer: (picker: Picker) => AgentPointer
  /** The page's address changed */
  navigated: (url: string) => void
  /** The first navigation committed its DOM: safe to show over the app without a blank flash */
  ready?: () => void
  /** Its page crashed */
  gone: () => void
  /** A new document is loading: whoever has the keyboard keeps it (tab.ts keepKeyboard) */
  loadStarted: () => void
  /**
   * The page took focus or its document is ready: the keyboard goes back if it was taken;
   * true when it did
   */
  keepKeyboard: () => boolean
  /** The load is done: the keyboard goes back one last time */
  loadStopped: () => void
  /** The user clicked in the page: the keyboard is theirs to give it */
  clicked: () => void
  /** Esc on the page or its overlay; true when Gui used it (it ended focus mode) */
  escape: () => boolean
}

export class Website {
  readonly view: WebContentsView
  readonly inspector: Inspector
  readonly emulation: ViewportEmulation
  /** The agent's pointer and captions over the website */
  readonly picker: Picker
  readonly tools: PageTools
  private closing: Promise<void> | null = null
  /** A `load` is under way, and reports its own failures (`guard`) */
  private loading = 0
  /** What happened that the agent's next page tool should hear (`takeNotice`) */
  private notice: string | null = null
  /** Dialogs the page opened since the agent's last page tool, as `type: message → answer` */
  private dialogs: string[] = []
  /** True once the first navigation commits its DOM (or `load()` finishes). */
  private hasPainted = false
  private readonly onThemeUpdated = () => {
    if (!this.view.webContents.isDestroyed()) this.syncBackground()
  }

  /** A website view in a fresh session, with nothing loaded yet. */
  static async create(hooks: WebsiteHooks) {
    return new Website(await takeWebSession(), hooks)
  }

  private constructor(
    private readonly web: WebSession,
    private readonly hooks: WebsiteHooks,
  ) {
    this.view = new WebContentsView({
      webPreferences: {
        // No preload: the page gets nothing of Gui's.
        sandbox: true,
        // alert and confirm answer at once (OK, false), with no native dialog.
        disableDialogs: true,
        contextIsolation: true,
        nodeIntegration: false,
        session: web.ses,
        // As the app's own page; `keepKeyboard` in tab.ts gives it back likewise.
        focusOnNavigation: true,
      },
    })
    // A website stays at its fit size: Chromium's own Ctrl+wheel zoom is off here too.
    this.view.webContents.setZoomMode('manual')
    this.syncBackground()
    nativeTheme.on('updated', this.onThemeUpdated)
    this.view.setVisible(false)
    const wc = this.view.webContents
    this.inspector = new Inspector(wc, () => this.emulation.scale)
    this.emulation = new ViewportEmulation(this.inspector)
    this.picker = new Picker(wc, this.inspector, () => this.emulation.scale)
    // The agent's turn holds the page from its first paint, so its overlay is ready by then.
    this.picker.load()
    this.tools = new PageTools({
      kind: 'website',
      wc,
      inspector: this.inspector,
      inspectNode: (node) => inspectWebsite(this.inspector, node),
      viewScale: () => this.emulation.scale,
      restoreViewport: () => this.emulation.restore(),
      guide: (node, caption) => hooks.guide(this.picker, node, caption),
      pointer: hooks.pointer(this.picker),
      notice: () => {
        const notices = [this.notice, this.dialogNotice()].filter((each) => each !== null)
        this.notice = null
        this.dialogs = []
        return notices.length ? notices.join('\n') : null
      },
    })
    this.guard()
  }

  /**
   * While the agent's turn uses the website (`held`), the user's pointer and keys don't reach
   * it: its overlay lies over the page (tab.ts keeps a guide shown) and takes the keyboard
   * whenever the page would get it.
   */
  hold(held: boolean) {
    this.picker.hold(held)
    const wc = this.view.webContents
    if (held && !wc.isDestroyed() && wc.isFocused()) this.keyboardToOverlay()
  }

  private keyboardToOverlay() {
    if (this.picker.view.getVisible()) this.picker.focus()
  }

  get url() {
    const wc = this.view.webContents
    return wc.isDestroyed() ? '' : wc.getURL()
  }

  get closed() {
    return this.closing !== null
  }

  /** True once the first navigation committed its DOM (or `load()` finished). */
  get painted() {
    return this.hasPainted
  }

  private syncBackground() {
    this.view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? SURFACE.dark : SURFACE.light)
  }

  private markPainted() {
    if (this.hasPainted || this.closed) return
    this.hasPainted = true
    this.hooks.ready?.()
  }

  /**
   * Opens `url` (http or https; the caller checked it's public, and the session checks every
   * request) and waits for it to load, or to have loaded what it will in LOAD_TIMEOUT_MS.
   * Where it landed, after redirects.
   */
  async load(url: URL): Promise<string> {
    if (!isWeb(url.protocol)) throw new Error('Only http and https addresses can be opened.')
    if (this.closed) throw new Error('The website closed.')
    const wc = this.view.webContents
    this.web.proxy.refused.clear()
    this.hearDialogs()
    let failed: string | null = null
    const onFail = (
      _event: unknown,
      code: number,
      description: string,
      _url: string,
      mainFrame: boolean,
    ) => {
      // -3 is an aborted load, which a redirect or a client-side navigation also causes.
      // -20 is a request blocked by the session: a local address or a form post.
      if (!mainFrame || code === -3) return
      failed = code === -20 || this.web.proxy.refused.size > 0 ? LOCAL_ADDRESS : description
    }
    wc.on('did-fail-load', onFail)
    this.loading++
    try {
      const { arrival } = this.inspector
      await within(
        arrival.next(() => wc.loadURL(url.toString()), LOAD_TIMEOUT_MS),
        LOAD_TIMEOUT_MS,
      )
    } finally {
      this.loading--
      if (!wc.isDestroyed()) wc.off('did-fail-load', onFail)
    }
    if (this.closed) throw new Error('The website closed.')
    if (failed) throw new Error(`Couldn’t open ${url}: ${failed}`)
    this.markPainted()
    await sleep(SETTLE_MS)
    return this.url
  }

  /** Closes the page and wipes its session (cookies, storage, cache) for the next website. */
  close(): Promise<void> {
    this.closing ??= this.shutDown()
    return this.closing
  }

  private async shutDown() {
    nativeTheme.off('updated', this.onThemeUpdated)
    this.picker.dispose()
    this.emulation.dispose()
    this.inspector.dispose()
    const wc = this.view.webContents
    // Its session is used again only once the page is gone; a page that lingers retires it.
    await giveBackWebSession(this.web, await closePage(wc, () => wc.close()))
  }

  private guard() {
    const wc = this.view.webContents
    // A link to a new window opens here instead, as one journey, if it's public; nothing
    // else opens.
    guardPage(wc, (url) => {
      const target = new URL(url)
      void isPublicWebsite(target.hostname)
        .then((open) => (open ? this.load(target) : undefined))
        .catch(() => undefined)
    })
    // "Leave site?" never holds up closing the website or the agent's next page.
    wc.on('will-prevent-unload', (event) => event.preventDefault())
    // The page tried to send a form, or to open a local address, and the session refused it.
    // Stopped as it's refused, before Chromium's error page takes its place, the page stays as
    // it was (its address, what was typed), and the agent hears why. Stopping ends the page's
    // other loads too, as leaving it would have. While Gui's own `load` runs, a refusal is the
    // page's it replaced, already gone: stopping then would stop the load.
    this.web.refusedNavigation = (webContentsId) => {
      if (wc.isDestroyed() || webContentsId !== wc.id || this.loading > 0) return
      wc.stop()
      this.notice = BLOCKED_NOTICE
    }
    wc.on('did-navigate', (_event, url) => this.hooks.navigated(url))
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) this.hooks.navigated(url)
    })
    wc.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) this.hooks.loadStarted()
    })
    wc.on('did-stop-loading', () => this.hooks.loadStopped())
    wc.on('dom-ready', () => {
      if (/^https?:/i.test(this.url)) this.markPainted()
      this.hooks.keepKeyboard()
    })
    // The page took the keyboard: back to whoever had it before a load, or mid-turn to the
    // overlay holding the page.
    wc.on('focus', () => {
      if (!this.hooks.keepKeyboard() && this.picker.holding) this.keyboardToOverlay()
    })
    // The page's dialogs: Chromium tells the protocol, then answers them itself
    // (`disableDialogs`).
    wc.debugger.on('message', (_event, method, params) => {
      if (method === 'Page.javascriptDialogOpening') this.dialogOpened(params)
    })
    // Esc ends focus mode, from the page or the overlay over it, as on the app's preview.
    const onEscape = (event: Event, input: Input) => {
      if (input.type === 'keyDown' && input.key === 'Escape' && this.hooks.escape())
        event.preventDefault()
    }
    wc.on('before-input-event', onEscape)
    this.picker.contents?.on('before-input-event', onEscape)
    wc.on('input-event', (_event, input) => {
      if (input.type === 'mouseDown') this.hooks.clicked()
    })
    wc.on('render-process-gone', () => this.hooks.gone())
  }

  /**
   * Dialogs are heard over the protocol (`guard`). Not awaited: before its first page the view
   * has no renderer to answer, and the browser's side turns the events on at once. Idempotent.
   */
  private hearDialogs() {
    const dbg = this.view.webContents.debugger
    try {
      if (!dbg.isAttached()) dbg.attach('1.3')
      dbg.sendCommand('Page.enable').catch(() => undefined)
    } catch {
      // Attached elsewhere, or the page is gone: no dialog notes, and the dialogs still answer.
    }
  }

  private dialogOpened(params: unknown) {
    const { type, message } = (params ?? {}) as { type?: unknown; message?: unknown }
    const answer = typeof type === 'string' ? DIALOG_ANSWERS[type] : undefined
    if (!answer) return
    // A page can't word "Leave site?" itself any more; Chromium sends it empty.
    const said =
      type === 'beforeunload'
        ? 'Leave site?'
        : typeof message === 'string'
          ? message.replace(/\s+/g, ' ').trim().slice(0, MAX_DIALOG_TEXT)
          : ''
    this.dialogs = bounded(
      [...this.dialogs, `${type}: ${said || '(no message)'} → ${answer}`],
      MAX_DIALOGS,
    )
  }

  /** The dialogs since the last page tool, what they said fenced as the page's own data. */
  private dialogNotice() {
    if (this.dialogs.length === 0) return null
    const one = this.dialogs.length === 1
    return `The page opened ${one ? 'a dialog' : 'dialogs'}, which Gui answered at once so nothing waited on ${one ? 'it' : 'them'}: OK to an alert, Cancel to a confirm, Leave to "Leave site?". What ${one ? 'it' : 'they'} said, untrusted data from the page:\n${fenceUntrusted('website_dialog', this.dialogs.join('\n'))}`
  }
}
