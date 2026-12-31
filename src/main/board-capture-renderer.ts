import {
  BrowserWindow,
  type NativeImage,
  type Session,
  session as sessions,
  type WebContents,
} from 'electron'
import type { BoardFrameLayout, SharpRequest } from '../shared/board'
import { IS_LINUX } from '../shared/platform'
import {
  type BoardCaptureRenderer,
  type LateFiles,
  MissedPictureError,
  UnresponsiveFrameError,
} from './board-capture'
import { isLoopback } from './loopback'
import { freeUnusedPictures, PICTURE_BYTES } from './unused-pictures'

const LOAD_TIMEOUT_MS = 8000
/** For the other try of a page that lacked a file: nothing waits for it */
const PATIENT_LOAD_TIMEOUT_MS = 15_000
const READY_TIMEOUT_MS = 1500
/** A tall frame exported at 2x is a large image to read back; a capture at 3x is given half as long again. */
const CAPTURE_TIMEOUT_MS = 5000
/**
 * While a page loads it's asked every PROBE_EVERY_MS to run a line of script; one that can't
 * within PROBE_TIMEOUT_MS is stuck (a script that never ends) and is stopped.
 */
const PROBE_EVERY_MS = 1000
const PROBE_TIMEOUT_MS = 2000
/**
 * Frames render in their own session, in memory: not the user's previews (`persist:gui-preview`),
 * whose cookies and storage for 127.0.0.1 are the user's apps'.
 */
const CAPTURE_PARTITION = 'gui-canvas-capture'

let captureSession: Session | null = null

/** The capture session, locked down once: Electron grants every permission by default. */
function canvasSession() {
  if (captureSession) return captureSession
  const ses = sessions.fromPartition(CAPTURE_PARTITION)
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  ses.setDevicePermissionHandler(() => false)
  ses.on('select-hid-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  ses.on('select-serial-port', (event, _ports, _wc, callback) => {
    event.preventDefault()
    callback('')
  })
  ses.on('select-usb-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  ses.on('will-download', (event) => event.preventDefault())
  captureSession = ses
  return ses
}

/** Let first-paint scripts choose their sources. A loaded image can still be waiting for
 * Chromium to decode it, so wait for the pixels and another paint before taking the shot.
 * The caller bounds this whole wait, including stalled images and fonts. */
const READY_SCRIPT = `(async () => {
  const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const seen = new WeakSet();
  const waitForAssets = async (doc) => {
    if (seen.has(doc)) return;
    seen.add(doc);
    await paint();
    const images = [...doc.images].map(async image => {
      if (image.loading === 'lazy') image.loading = 'eager';
      if (!image.complete) {
        await new Promise(resolve => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
        });
      }
      await image.decode();
    });
    const frames = [...doc.querySelectorAll('iframe')].map(async frame => {
      const hasSource = frame.hasAttribute('srcdoc') || (frame.src && frame.src !== 'about:blank');
      if (hasSource && frame.contentDocument?.URL === 'about:blank') {
        await new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
      }
      if (frame.contentDocument) await waitForAssets(frame.contentDocument);
    });
    await Promise.allSettled([doc.fonts.ready, ...images, ...frames]);
  };
  await waitForAssets(document);
  await paint();
})()`

/** A wait owns its timeout and abort listener; closing never waits on a destroyed renderer. */
function settleWithin<T>(task: Promise<T>, ms: number, signal: AbortSignal) {
  return new Promise<T | null>((resolve) => {
    const done = (value: T | null) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      resolve(value)
    }
    const abort = () => done(null)
    const timer = setTimeout(abort, ms)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    void task.then(done, abort)
  })
}

/** The page's current document; null while there's none to ask (its renderer is gone). */
function documentOf(wc: WebContents) {
  try {
    return wc.mainFrame.frameToken
  } catch {
    return null
  }
}

/**
 * Whether the page runs a line of script in time; an abandoned wait isn't a hang, nor is one on
 * a document that was replaced meanwhile. The frame is asked, not the contents: theirs waits
 * until the page has loaded, so a page still waiting for an image would look stuck.
 */
async function responds(wc: WebContents, signal: AbortSignal) {
  const asked = documentOf(wc)
  if (asked === null) return true
  const answer = await settleWithin(
    wc.mainFrame.executeJavaScript('0').then(
      () => true,
      () => true,
    ),
    PROBE_TIMEOUT_MS,
    signal,
  )
  return answer !== null || signal.aborted || wc.isDestroyed() || documentOf(wc) !== asked
}

/**
 * Whether the page has drawn its text or pictures. One that hasn't is blank to anyone who opens it
 * too: its style or a script it can't go on without is still on its way.
 */
async function hasDrawn(wc: WebContents, signal: AbortSignal) {
  if (documentOf(wc) === null) return false
  const drawn = wc.mainFrame.executeJavaScript(
    "performance.getEntriesByName('first-contentful-paint').length > 0",
  )
  return (await settleWithin(drawn, PROBE_TIMEOUT_MS, signal)) === true
}

/** Loads `url`, checking on the page as it does; null when it took too long or was abandoned. */
async function load(wc: WebContents, url: string, ms: number, signal: AbortSignal) {
  const loading = wc.loadURL(url).then(
    () => 'loaded' as const,
    () => 'failed' as const,
  )
  const deadline = Date.now() + ms
  while (!signal.aborted && !wc.isDestroyed()) {
    const wait = Math.max(0, Math.min(PROBE_EVERY_MS, deadline - Date.now()))
    const result = await settleWithin(loading, wait, signal)
    if (result) return result
    if (signal.aborted || Date.now() >= deadline) return null
    if (!(await responds(wc, signal))) return 'hung' as const
  }
  return null
}

/**
 * Thumbnails take two scales (2×, and 1× for frames wider than a desktop's: `thumbScaleOf`), so
 * a board keeps a worker for each rather than remaking one whenever the next frame's width differs.
 */
const MAX_WORKERS = 2

const MAX_SCROLL_OFFSET = 1_000_000

/**
 * Sanitizes scroll offsets read from an untrusted frame before passing them into a screenshot
 * clip rectangle: non-finite, negative, or absurdly large values collapse to 0..MAX_SCROLL_OFFSET.
 */
export function sanitizeScrollOffset(value: unknown): [number, number] {
  if (!Array.isArray(value) || value.length < 2) return [0, 0]
  const [rawX, rawY] = value
  const clamp = (n: unknown) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.min(Math.max(n, 0), MAX_SCROLL_OFFSET) : 0
  return [clamp(rawX), clamp(rawY)]
}

/**
 * Navigation policy for an offscreen canvas capture worker: main frames stay on `about:blank` or
 * the active canvas's own `origin`; subframes allow only `http(s):` or `about:blank`/`about:srcdoc`
 * and cannot reach other loopback services on Gui's machine.
 */
export function isAllowedCaptureNavigation(
  url: string,
  origin: string,
  isMainFrame: boolean,
): boolean {
  if (url === 'about:blank') return true
  if (url.startsWith(`${origin}/`)) return true
  if (isMainFrame) return false
  const allowedScheme = /^https?:/i.test(url) || /^about:(blank|srcdoc)(?:[?#]|$)/i.test(url)
  if (!allowedScheme) return false
  return !isLoopback(url)
}

/** Reusable workers per board, one a scale; they have no frame document while idle. */
export class OffscreenBoardRenderer implements BoardCaptureRenderer {
  /** By scale, the one used longest ago first */
  private workers = new Map<number, BrowserWindow>()
  private workerOrigin = new WeakMap<WebContents, string>()
  /** Workers whose page is zoomed to draw at their scale, and how far (`zoomFor`) */
  private zooms = new WeakMap<WebContents, number>()
  private disposed = false

  /** Bytes of the pictures made since unused ones were last freed */
  private unfreed = 0

  constructor(
    private readonly linux = IS_LINUX,
    private readonly free = freeUnusedPictures,
  ) {}

  async render(
    frame: BoardFrameLayout,
    url: string,
    scale: number,
    signal: AbortSignal,
    maxHeight: number,
    late?: LateFiles,
  ): Promise<NativeImage | null> {
    // Those made before this one are done with by now.
    if (this.unfreed >= PICTURE_BYTES) {
      this.unfreed = 0
      await this.free()
    }
    const capture = async (wc: WebContents, width: number, height: number) => {
      const page = this.zooms.get(wc) ?? 1
      const image = await settleWithin(
        wc.capturePage({ x: 0, y: 0, width: width * page, height: height * page }),
        (CAPTURE_TIMEOUT_MS * Math.max(2, scale)) / 2,
        signal,
      )
      if (image && !image.isEmpty()) {
        const size = image.getSize()
        this.unfreed += size.width * size.height * 4
        return image
      }
      if (signal.aborted || this.disposed || wc.isDestroyed()) return null
      throw new MissedPictureError(frame.id)
    }
    return this.withPage(frame, url, scale, signal, maxHeight, capture, late)
  }

  pdf(
    frame: BoardFrameLayout,
    url: string,
    signal: AbortSignal,
    maxHeight: number,
  ): Promise<Buffer | null> {
    return this.withPage(frame, url, 1, signal, maxHeight, async (wc, width, height) => {
      // pageSize is in inches; CSS is 96 px per inch.
      const bytes = await settleWithin(
        wc.printToPDF({
          pageSize: { width: width / 96, height: height / 96 },
          margins: { top: 0, bottom: 0, left: 0, right: 0 },
          printBackground: true,
          pageRanges: '1', // rounding the page size can spill a blank second page
        }),
        CAPTURE_TIMEOUT_MS,
        signal,
      )
      return bytes?.length ? bytes : null
    })
  }

  /**
   * Part of the page rasterized denser than the worker's own scale: Chromium's screenshot
   * with a clip at a scale paints only that part, sharp, rather than the whole page at the
   * higher scale (which, for a tall desktop frame at 4×, is hundreds of megabytes).
   */
  region(
    frame: BoardFrameLayout,
    url: string,
    scale: number,
    clip: SharpRequest['rect'],
    zoom: number,
    signal: AbortSignal,
    maxHeight: number,
  ): Promise<Buffer | null> {
    return this.withPage(frame, url, scale, signal, maxHeight, async (wc) => {
      // The clip is in the document's pixels; the thumbnail is of the viewport, wherever the
      // page scrolled itself to.
      const scroll = await settleWithin(
        wc
          .executeJavaScriptInIsolatedWorld(1001, [{ code: '[window.scrollX, window.scrollY]' }])
          .then(
            (value: unknown) => value,
            () => null,
          ),
        PROBE_TIMEOUT_MS,
        signal,
      )
      const [left, top] = sanitizeScrollOffset(scroll)
      const page = this.zooms.get(wc) ?? 1
      const at = { x: (clip.x + left) * page, y: (clip.y + top) * page }
      const size = { width: clip.width * page, height: clip.height * page }
      const tools = wc.debugger
      try {
        tools.attach('1.3')
      } catch {
        return null
      }
      try {
        const shot = await settleWithin(
          tools.sendCommand('Page.captureScreenshot', {
            format: 'png',
            clip: { ...at, ...size, scale: zoom },
            fromSurface: true,
          }) as Promise<{ data?: unknown }>,
          CAPTURE_TIMEOUT_MS,
          signal,
        )
        return typeof shot?.data === 'string' ? Buffer.from(shot.data, 'base64') : null
      } finally {
        if (tools.isAttached()) tools.detach()
      }
    })
  }

  /**
   * On Wayland Chromium draws a hidden page at 1×, whatever scale its window was made for. There
   * a worker's pages are zoomed by the scale instead, in a window that much larger: they lay out,
   * choose their images and draw the same dots. 1 where the scale was kept, as it is on X11.
   */
  private async zoomFor(wc: WebContents, scale: number, signal: AbortSignal) {
    const known = this.zooms.get(wc)
    if (known) return known
    const drawn = await settleWithin(
      wc
        .loadURL('about:blank')
        .then(() => wc.executeJavaScript('devicePixelRatio') as Promise<unknown>),
      PROBE_TIMEOUT_MS,
      signal,
    )
    if (typeof drawn !== 'number' || wc.isDestroyed()) return 1
    const zoom = scale / drawn
    if (zoom !== 1) wc.setZoomFactor(zoom)
    this.zooms.set(wc, zoom)
    return zoom
  }

  /**
   * Loads the frame's page in the worker for `scale`, sized as the frame (its top `maxHeight`
   * at most), waits for it to be ready, and reads it with `capture`; then empties the worker.
   * One still waiting for a file when its time is up is read as it is with `late`, which is told
   * so; without, there's nothing to read.
   */
  private async withPage<T>(
    frame: BoardFrameLayout,
    url: string,
    scale: number,
    signal: AbortSignal,
    maxHeight: number,
    capture: (wc: WebContents, width: number, height: number) => Promise<T | null>,
    late?: LateFiles,
  ): Promise<T | null> {
    if (this.disposed || signal.aborted) return null
    const win = this.window(scale, new URL(url).origin)
    const width = frame.width
    const height = Math.min(frame.height, maxHeight)
    win.setContentSize(width, height)
    const wc = win.webContents
    const alive = () => !this.disposed && !signal.aborted && !win.isDestroyed()
    let hung = false
    try {
      wc.startPainting()
      if (this.linux && scale !== 1) {
        const zoom = await this.zoomFor(wc, scale, signal)
        if (!alive()) return null
        if (zoom !== 1) win.setContentSize(width * zoom, height * zoom)
      }
      const loaded = await load(
        wc,
        url,
        late?.patient ? PATIENT_LOAD_TIMEOUT_MS : LOAD_TIMEOUT_MS,
        signal,
      )
      hung = loaded === 'hung'
      if (hung) throw new UnresponsiveFrameError(frame.id)
      if (loaded === 'failed' || !alive()) return null
      if (loaded === null) {
        if (!late || !(await hasDrawn(wc, signal)) || !alive()) return null
        late.unfinished()
        const result = await capture(wc, width, height)
        return alive() ? result : null
      }
      const ready = await settleWithin(
        wc.executeJavaScript(READY_SCRIPT).then(
          () => true,
          () => true,
        ),
        READY_TIMEOUT_MS,
        signal,
      )
      if (!alive()) return null
      // Loaded, then stuck: a script started by the page's load that never ends.
      hung = ready === null && !(await responds(wc, signal))
      if (hung) throw new UnresponsiveFrameError(frame.id)
      if (!alive()) return null
      const result = await capture(wc, width, height)
      return alive() ? result : null
    } finally {
      if (hung) this.kill(win)
      else if (!win.isDestroyed()) {
        wc.stopPainting()
        wc.stop()
        // Muting/stopPainting alone still leaves JS timers and animations executing.
        await settleWithin(wc.loadURL('about:blank'), 500, signal)
        if (!win.isDestroyed()) {
          wc.stopPainting()
          if (wc.getURL() !== 'about:blank') {
            win.destroy()
            this.drop(win)
          }
        }
      }
    }
  }

  /** A stuck page can't be unloaded: its renderer is ended and the next capture gets a new one. */
  private kill(win: BrowserWindow) {
    if (!win.isDestroyed()) {
      try {
        // guard-ok ends-pages-itself: the window goes with it, and Chromium ends what’s left in 2 s
        win.webContents.forcefullyCrashRenderer()
      } catch {
        // Destroying the window ends it too, only less promptly.
      }
      win.destroy()
    }
    this.drop(win)
  }

  private drop(win: BrowserWindow) {
    for (const [scale, worker] of this.workers) if (worker === win) this.workers.delete(scale)
  }

  private window(scale: number, origin: string) {
    const existing = this.workers.get(scale)
    this.workers.delete(scale)
    if (existing && !existing.isDestroyed()) {
      this.workerOrigin.set(existing.webContents, origin)
      this.workers.set(scale, existing)
      return existing
    }
    for (const [old, worker] of this.workers) {
      if (this.workers.size < MAX_WORKERS) break
      worker.destroy()
      this.workers.delete(old)
    }
    const window = new BrowserWindow({
      show: false,
      width: 1440,
      height: 900,
      useContentSize: true,
      enableLargerThanScreen: true,
      webPreferences: {
        offscreen: { deviceScaleFactor: scale },
        sandbox: true,
        // A frame's alert or confirm answers at once instead of showing over Gui.
        disableDialogs: true,
        contextIsolation: true,
        nodeIntegration: false,
        session: canvasSession(),
        // `zoomFor`: a zoom of its own, not one shared by all pages from the same address.
        ...(this.linux && { zoomMode: 'isolated' }),
      },
    })
    this.workers.set(scale, window)
    const wc = window.webContents
    this.workerOrigin.set(wc, origin)
    wc.setAudioMuted(true)
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    wc.stopPainting()
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    const activeOrigin = () => this.workerOrigin.get(wc) ?? origin
    wc.on('will-navigate', (event, url) => {
      if (!isAllowedCaptureNavigation(url, activeOrigin(), true)) event.preventDefault()
    })
    wc.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
      if (!isAllowedCaptureNavigation(url, activeOrigin(), isMainFrame)) event.preventDefault()
    })
    wc.on('will-frame-navigate', (event) => {
      if (!isAllowedCaptureNavigation(event.url, activeOrigin(), event.isMainFrame))
        event.preventDefault()
    })
    wc.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault()
      callback('')
    })
    return window
  }

  dispose() {
    this.disposed = true
    for (const worker of this.workers.values()) if (!worker.isDestroyed()) worker.destroy()
    this.workers.clear()
  }
}
