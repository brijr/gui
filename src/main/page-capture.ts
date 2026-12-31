import type { NativeImage, Rectangle, Size, WebContents, WebContentsView } from 'electron'
import { type ViewportRect, viewportRect, viewRectFromViewport } from '../shared/coords'
import { CaptureInterrupted } from './errors'

/**
 * Two ways to picture the page. Chromium's own capture (`Page.captureScreenshot`) draws the
 * page again for it: it can reach past the viewport and lay out at another width, but until
 * it's done the live preview is drawn at the capture's offset and scale, so the user sees the
 * page flash small into a corner (`awaitCapture`). A copy of what's on screen (`copyShown`)
 * changes nothing the user sees; it has only what the preview shows, as it shows it.
 */

/** How long a page on screen gets to draw two frames before a copy gives up on it. */
const DRAWN_TIMEOUT_MS = 300

/** Resolves once the page has drawn two more frames: a change made before is on screen. */
const TWO_FRAMES =
  'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'

type PageView = Pick<WebContentsView, 'webContents' | 'getBounds' | 'setBounds'>

/** The pages Chromium is taking captures of: how many, and the view resized meanwhile. */
const captured = new WeakMap<
  object,
  { left: number; resized: { view: PageView; was: Size } | null }
>()

/** The views off screen, whose pages hear nothing of their size (`setPageShown`). */
const offScreen = new WeakSet<PageView>()

/**
 * Sets the bounds of a page's view. Every view whose page is captured goes through this: once
 * Chromium is done with a capture, it gives the page the size it had when the capture began,
 * whatever the view was given meanwhile. One begun as the user leaves the tab only ends when
 * they're back, after the tab was laid out for the window as it is now. `sayAgain` puts that
 * right.
 */
export function setPageBounds(view: PageView, bounds: Rectangle) {
  const capture = captured.get(view.webContents)
  if (capture && !capture.resized) {
    const { width, height } = view.getBounds()
    if (width !== bounds.width || height !== bounds.height)
      capture.resized = { view, was: { width, height } }
  }
  view.setBounds(bounds)
}

/** A page's view went on or off screen: one whose capture ended off it is put right once back. */
export function setPageShown(view: PageView, shown: boolean) {
  if (!shown) {
    offScreen.add(view)
    return
  }
  offScreen.delete(view)
  if (captured.get(view.webContents)?.left === 0) sayAgain(view.webContents)
}

/** Chromium answered a capture of `wc`. */
function captureOver(wc: PageView['webContents']) {
  const capture = captured.get(wc)
  if (capture && --capture.left === 0) sayAgain(wc)
}

/**
 * A view resized under a capture that's over says its size again, by way of the one the page
 * was given back: that alone changes nothing, but without it the view's own size wouldn't be
 * news, and the page would never hear it. Nothing is drawn in between.
 */
function sayAgain(wc: PageView['webContents']) {
  const resized = captured.get(wc)?.resized
  if (resized && !wc.isDestroyed()) {
    const { view, was } = resized
    if (offScreen.has(view)) return
    const bounds = view.getBounds()
    view.setBounds({ ...bounds, ...was })
    view.setBounds(bounds)
  }
  captured.delete(wc)
}

/** The inspector's protocol commands (Inspector.command). */
interface Commands {
  command<T>(method: string, params?: Record<string, unknown>): Promise<T>
}

/**
 * Waits for a page capture Chromium is taking (`sent`). For a capture Chromium draws the page
 * at the clip's offset and scale, and puts the page's own emulation back only when the
 * capture comes back. One the page reloads, navigates or crashes under never comes back, and
 * left the preview drawn small inside its device frame until the frame changed. So this gives
 * up on such a capture at once (CaptureInterrupted), or after `timeoutMs`, and calls `lost` so
 * the viewport is sent again: then, and once Chromium does answer, which puts back the
 * emulation the capture started with, perhaps no longer the current one.
 */
export async function awaitCapture<T>(
  wc: WebContents,
  sent: Promise<T>,
  timeoutMs: number,
  lost: () => void,
): Promise<T> {
  const capture = captured.get(wc) ?? { left: 0, resized: null }
  capture.left++
  captured.set(wc, capture)
  const over = () => captureOver(wc)
  sent.then(over, over)
  let stop = () => {}
  const cutShort = new Promise<never>((_resolve, reject) => {
    const interrupted = () => reject(new CaptureInterrupted())
    const timer = setTimeout(() => reject(new Error('Page.captureScreenshot timed out')), timeoutMs)
    wc.on('did-navigate', interrupted)
    wc.on('render-process-gone', interrupted)
    stop = () => {
      clearTimeout(timer)
      if (wc.isDestroyed()) return
      wc.off('did-navigate', interrupted)
      wc.off('render-process-gone', interrupted)
    }
  })
  try {
    return await Promise.race([sent, cutShort])
  } catch (error) {
    lost()
    sent.then(lost, lost)
    throw error
  } finally {
    stop()
  }
}

/**
 * Whether the page is on screen: its view showing, in a window that isn't minimized or
 * covered. Then Chromium keeps drawing it, and the frame it drew last is what the user sees.
 */
export function onScreen(wc: Pick<WebContents, 'isDestroyed' | 'mainFrame'>): boolean {
  try {
    return !wc.isDestroyed() && wc.mainFrame?.visibilityState === 'visible'
  } catch {
    return false
  }
}

/**
 * The page's own scripts have all come, or failed to: each one has a timing entry by then. Not
 * another site's (analytics, a widget), which may never answer. A script Chromium keeps no entry
 * for counts as still to come, and so does an async module (React Router's and React's own start of
 * an app): what it imports holds up the load too, and nothing says when that's all in.
 */
const OWN_SCRIPTS_CAME = `[...document.scripts].every((script) => {
  if (script.noModule) return true
  if (script.src && new URL(script.src).origin !== location.origin) return true
  if (script.type === 'module' && script.async) return false
  return !script.src || performance.getEntriesByName(script.src).length > 0
})`

/** Gui's world in the page, where page scripts can't patch what it uses */
async function guiWorld(inspector: Commands) {
  const { frameTree } = await inspector.command<{ frameTree: { frame: { id: string } } }>(
    'Page.getFrameTree',
  )
  const { executionContextId } = await inspector.command<{ executionContextId: number }>(
    'Page.createIsolatedWorld',
    { frameId: frameTree.frame.id, worldName: 'gui-tools' },
  )
  return executionContextId
}

/** Whether the page has all of its own scripts, which may build all it shows. */
export async function ownScriptsCame(inspector: Commands): Promise<boolean> {
  const { result } = await inspector.command<{ result: { value?: unknown } }>('Runtime.evaluate', {
    expression: OWN_SCRIPTS_CAME,
    contextId: await guiWorld(inspector),
    returnByValue: true,
  })
  return result.value === true
}

/** The error screens dev servers lay over the app's page: Vite's, Nuxt's, webpack's and Next.js's */
const ERROR_SCREEN = `!!document.querySelector('vite-error-overlay, nuxt-error-overlay, #webpack-dev-server-client-overlay') ||
  [...document.querySelectorAll('nextjs-portal')].some((portal) =>
    portal.shadowRoot?.querySelector('[data-nextjs-dialog], [data-nextjs-dialog-overlay]'))`

/** Whether the page's dev server has laid an error over it. */
export async function showsErrorScreen(inspector: Commands): Promise<boolean> {
  const { result } = await inspector.command<{ result: { value?: unknown } }>('Runtime.evaluate', {
    expression: ERROR_SCREEN,
    contextId: await guiWorld(inspector),
    returnByValue: true,
  })
  return result.value === true
}

/**
 * Waits for the page to draw two more frames, so a change made before (a scroll, a style, our
 * highlight hidden) is on screen; false when it doesn't within DRAWN_TIMEOUT_MS (out of sight,
 * or too busy to draw). Runs in Gui's world, where page scripts can't patch
 * requestAnimationFrame.
 */
export async function drawnAgain(inspector: Commands): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    const contextId = await guiWorld(inspector)
    const drawn = inspector
      .command<{ result: { value?: unknown } }>('Runtime.evaluate', {
        expression: TWO_FRAMES,
        contextId,
        awaitPromise: true,
        returnByValue: true,
      })
      .then(
        ({ result }) => result.value === true,
        () => false,
      )
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(resolve, DRAWN_TIMEOUT_MS, false)
    })
    return await Promise.race([drawn, late])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** How often a page in sight is looked at again, in case it goes out of sight meanwhile. */
const SIGHT_MS = 50
/** Between the frames asked of a page out of sight, about a display's. */
const UNSEEN_FRAME_MS = 16

/**
 * Runs `act` with the page drawing frames, in sight or not (`unseen`, as the page itself says).
 * Chromium draws none for a page out of sight (behind another tab, or in a hidden window), and
 * some of its answers, a wheel's above all, only come with one. So while it's out of sight a
 * pixel of it is copied, over and over, and thrown away: each copy has Chromium draw a frame.
 * The page isn't told that it's seen (`stayHidden`): it hears no visibilitychange or focus.
 */
export async function whileDrawing<T>(
  wc: Pick<WebContents, 'capturePage' | 'isDestroyed' | 'mainFrame'>,
  unseen: boolean,
  act: () => Promise<T>,
): Promise<T> {
  let over = false
  const acting = act().finally(() => {
    over = true
  })
  const ended = acting.then(
    () => undefined,
    () => undefined,
  )
  let copying = unseen
  while (!over && !wc.isDestroyed()) {
    // Once out of sight, to the end: Electron calls a page being copied visible.
    copying ||= !onScreen(wc)
    let timer: NodeJS.Timeout | undefined
    const pause = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, copying ? UNSEEN_FRAME_MS : SIGHT_MS)
    })
    const drawn = copying
      ? wc.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true }).catch(() => null)
      : null
    await Promise.race([ended, Promise.all([pause, drawn])])
    clearTimeout(timer)
  }
  return acting
}

/**
 * Copies `area` (viewport CSS px) of the page from the frame on screen, where the view draws
 * the page at `viewScale` from its top-left corner (viewport.ts) and shows `viewport` of it:
 * at the screen's resolution, to the nearest pixel of the view. Nothing the user sees
 * changes. Null when not all of `area` is on screen, or the copy fails.
 */
export async function copyShown(
  wc: Pick<WebContents, 'capturePage'>,
  area: ViewportRect,
  viewport: { width: number; height: number },
  viewScale: number,
): Promise<NativeImage | null> {
  const inside =
    area.x >= -1 &&
    area.y >= -1 &&
    area.x + area.width <= viewport.width + 1 &&
    area.y + area.height <= viewport.height + 1
  if (!inside || !(viewScale > 0)) return null
  const want = viewRectFromViewport(area, viewScale)
  const shown = viewRectFromViewport(viewportRect(0, 0, viewport.width, viewport.height), viewScale)
  const left = Math.max(0, Math.round(want.x))
  const top = Math.max(0, Math.round(want.y))
  const right = Math.min(Math.floor(shown.width), Math.round(want.x + want.width))
  const bottom = Math.min(Math.floor(shown.height), Math.round(want.y + want.height))
  if (right - left < 1 || bottom - top < 1) return null
  try {
    // `onScreen` can say yes for a page out of sight that is being made to draw (whileDrawing):
    // without `stayHidden` it would hear that it's seen, and then that it isn't.
    const image = await wc.capturePage(
      { x: left, y: top, width: right - left, height: bottom - top },
      { stayHidden: true },
    )
    return image.isEmpty() ? null : image
  } catch {
    return null
  }
}
