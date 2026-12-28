import {
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  type HandlerDetails,
  screen,
  type WebContents,
  type WebFrameMain,
  type WindowOpenHandlerResponse,
} from 'electron'
import { PREVIEW_PARTITION } from './storage'
import { isAllowedPreviewFrameUrl, originOf } from './tab-helpers'
import { showWindow, showWindowInactive } from './window-presentation'

/**
 * Windows the user's own app opens: a sign-in that answers the page that asked for it (Firebase,
 * Auth0), or a file the app made (a PDF, a report). docs/security.md says what one may do.
 */

/** At most this many of a project's at a time; one more goes where it went without them. */
export const MAX_POP_UPS = 3
/** Room for the address in the title bar, however small the page wants its window. */
const MIN = { width: 440, height: 320 }
const USUAL = { width: 900, height: 700 }
/** What the title bar of a window that narrow has room for */
export const MAX_TITLE = 36

const isBlank = (url: string) => url === '' || url === 'about:blank'

/** `window.open`'s features ask for a page that can't answer the one that opened it. */
function withoutOpener(features: string) {
  return features
    .toLowerCase()
    .split(/[\s,]+/)
    .map((feature) => feature.split('='))
    .some(
      ([name, value = '']) =>
        (name === 'noopener' || name === 'noreferrer') && !/^(0|no|false)$/.test(value),
    )
}

/**
 * Whether what a page asked to open is a window of its own: a pop-up with a size, an empty page
 * the app fills itself, or a file the app made. A link, and `window.open` with just an address,
 * isn't (a click with ⇧ held asks for a new window too, but without features).
 */
export function wantsPopUp(
  { url, disposition, features }: Pick<HandlerDetails, 'url' | 'disposition' | 'features'>,
  isApp: (origin: string) => boolean,
) {
  if (url.startsWith('blob:')) return isApp(originOf(url) ?? '')
  if (withoutOpener(features)) return false
  if (isBlank(url)) return true
  return /^https?:/.test(url) && disposition === 'new-window' && features !== ''
}

/**
 * Whose page it is, for the title bar: the page's own title could name any site. Only what isn't
 * https says how it's loaded, and a long name loses its front: its end says who it belongs to.
 */
export function popUpTitle(origin: string) {
  const name = origin.replace(/^https:\/\//, '')
  return name.length > MAX_TITLE ? `…${name.slice(1 - MAX_TITLE)}` : name
}

/** The size the page asked for, as far as the screen and the address allow, in the middle of Gui. */
export function popUpBounds(
  asked: { width?: number; height?: number },
  over: Electron.Rectangle,
  area: Electron.Rectangle,
) {
  const fit = (side: 'width' | 'height') => {
    const wanted = asked[side]
    const size = Number.isFinite(wanted) ? Number(wanted) : USUAL[side]
    return Math.round(Math.min(Math.max(size, MIN[side]), area[side]))
  }
  const place = (at: 'x' | 'y', side: 'width' | 'height', size: number) => {
    const middle = over[at] + (over[side] - size) / 2
    return Math.round(Math.min(Math.max(middle, area[at]), area[at] + area[side] - size))
  }
  const width = fit('width')
  const height = fit('height')
  return { x: place('x', 'width', width), y: place('y', 'height', height), width, height }
}

const popUps = new WeakSet<WebContents>()
const popUpWindows = new WeakSet<BrowserWindow>()

/** Gui's own windows, for what's said to all of them: a page there may be anyone's. */
export function ownWindows() {
  return BrowserWindow.getAllWindows().filter((win) => !popUpWindows.has(win))
}

/** A page in such a window. It never fills the screen, which would hide its address. */
export function isPopUp(wc: WebContents) {
  return popUps.has(wc)
}

/** What a page there may do: go on the web and to the app's files, and open nothing further. */
function guard(page: WebContents) {
  popUps.add(page)
  page.setWindowOpenHandler(() => ({ action: 'deny' }))
  page.on('will-frame-navigate', (event) => {
    const { url, isMainFrame } = event
    const may = isAllowedPreviewFrameUrl(url, null) || (isMainFrame && /^blob:/i.test(url))
    if (!may) event.preventDefault()
  })
  page.on('will-redirect', (event) => {
    if (!isAllowedPreviewFrameUrl(event.url, null)) event.preventDefault()
  })
  page.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault()
    callback('')
  })
  // Made tiny or moved off the screen, its address couldn't be read.
  page.on('content-bounds-updated', (event) => event.preventDefault())
  // "Leave site?" can't be asked here, and mustn't keep the window, or Gui, open.
  page.on('will-prevent-unload', (event) => event.preventDefault())
}

/** The windows of one project opening, which close with it. */
export class PopUps {
  private readonly windows = new Set<BrowserWindow>()
  private closed = false

  get full() {
    return this.closed || this.windows.size >= MAX_POP_UPS
  }

  /** Their pages; one that closes itself is gone a moment before its window is. */
  private pages() {
    return [...this.windows].map((win) => win.webContents).filter((page) => !page.isDestroyed())
  }

  /** The page with this id is in one of them. */
  has(webContentsId: number) {
    return this.pages().some((page) => page.id === webContentsId)
  }

  /** Every page and frame in them */
  frames(): WebFrameMain[] {
    return this.pages().flatMap(({ mainFrame }) => [mainFrame, ...mainFrame.framesInSubtree])
  }

  /**
   * The answer that opens one over `parent`; unseen when its tab isn't the one in sight. Of the
   * window the page describes, only the size counts: Electron would also take a title, no title
   * bar, a place, or a see-through window from it.
   */
  open(url: string, parent: BrowserWindow, seen: boolean): WindowOpenHandlerResponse {
    const webPreferences = {
      partition: PREVIEW_PARTITION,
      preload: undefined,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      javascript: true,
      zoomFactor: 1,
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: { show: false, webPreferences },
      createWindow: (options) => {
        // The page Chromium made for it; a link's has none yet, and is loaded here.
        const { webContents: made } = options as { webContents?: WebContents }
        const area = screen.getDisplayMatching(parent.getBounds()).workArea
        const win = new BrowserWindow({
          ...popUpBounds(options, parent.getBounds(), area),
          minWidth: Math.min(MIN.width, area.width),
          minHeight: Math.min(MIN.height, area.height),
          parent,
          useContentSize: true,
          show: false,
          minimizable: false,
          fullscreenable: false,
          autoHideMenuBar: true,
          ...(made ? { webContents: made } : { webPreferences }),
        } as BrowserWindowConstructorOptions)
        this.add(win)
        if (!made && !isBlank(url)) win.loadURL(url).catch(() => undefined)
        // Not over another app the user went to meanwhile.
        if (seen && BrowserWindow.getFocusedWindow()) showWindow(win)
        else if (seen) showWindowInactive(win)
        return win.webContents
      },
    }
  }

  private add(win: BrowserWindow) {
    const page = win.webContents
    this.windows.add(win)
    popUpWindows.add(win)
    guard(page)
    let came = false
    const name = () => {
      const { origin, url } = page.mainFrame
      // A page shut in its own sandbox has no origin: then its address says where it came from.
      win.setTitle(popUpTitle(origin === 'null' ? (originOf(url) ?? url) : origin))
    }
    win.on('page-title-updated', (event) => event.preventDefault())
    name()
    page.on('did-navigate', () => {
      came = true
      name()
    })
    page.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
      if (isMainFrame && code !== -3) win.setTitle(`Can’t open ${popUpTitle(originOf(url) ?? url)}`)
    })
    page.on('render-process-gone', () => win.destroy())
    // Opened for a file that's saved rather than shown: a browser closes the empty window too.
    const saved = (_event: unknown, item: Electron.DownloadItem, from?: WebContents) => {
      if (from !== page || came) return
      item.once('done', () => {
        if (!came && !win.isDestroyed()) win.destroy()
      })
    }
    const { session } = page
    session.on('will-download', saved)
    win.once('closed', () => {
      session.off('will-download', saved)
      this.windows.delete(win)
    })
  }

  /** Their tab is in sight, in `parent`. */
  show(parent: BrowserWindow) {
    for (const win of this.windows) {
      win.setParentWindow(parent)
      showWindowInactive(win)
    }
  }

  /** Their tab isn't in sight, and may go to another window. */
  hide() {
    for (const win of this.windows) {
      win.setParentWindow(null)
      win.hide()
    }
  }

  closeAll() {
    for (const win of [...this.windows]) win.destroy()
  }

  /** The project is closing: no more of them. */
  close() {
    this.closed = true
    this.closeAll()
  }
}
