import {
  MessageChannelMain,
  type MessagePortMain,
  type WebContents,
  type WebContentsView,
} from 'electron'
import { Events } from '../shared/ipc'
import type { Rect, SheetStill, SheetStillsAnswer, SheetStillsMessage } from '../shared/types'

/*
 * Pictures of the tab's views under a sheet (the shortcuts, Custom Size…, a change's before
 * and after). The page, the chat and what lies over them are native views over the window's
 * own page, where the sheets are drawn, so a sheet can only show with them hidden. For the
 * window to dim under it rather than empty, main first pictures each view on screen and the
 * chrome draws the pictures exactly where the views are (app/sheet-stills.tsx); only once
 * they're on screen do the views hide and the sheet open. Once it has faded out, the views
 * come back over their pictures, which go when the views have drawn again. The pictures are
 * kept in memory only, and only while they're shown.
 */

/** A view to picture, where it is in the window. */
export interface StillView {
  view: WebContentsView
  /** Window DIPs: the chrome page's CSS pixels */
  rect: Rect
  /** A page, which draws all of its rect (a JPEG); else see-through around what it draws (a PNG) */
  opaque: boolean
  /** The part of the view's own page to picture, when only that part is in sight (a zoomed-in preview); all of it when absent */
  crop?: Rect
}

/**
 * How long a sheet waits on its pictures before it opens without them, over an empty window:
 * from the shortcut to the sheet starting to open, never much more than this. They take about
 * 60 ms, and several times that on a slow or busy computer.
 */
const STILLS_WAIT_MS = 400
/** A page's JPEG, at the screen's resolution: under the scrim, no different from the page. */
const STILLS_JPEG_QUALITY = 92
/** How long the views get to draw again over their pictures before those go anyway. */
const DRAWN_MS = 300
/** Gui's world in a view's page, where the page's own scripts can't patch requestAnimationFrame */
const GUI_WORLD = 1001
/** Resolves once the page has drawn two more frames: what changed before is on screen. */
const TWO_FRAMES =
  'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'

interface Shown {
  /** The pictures' own way to the chrome page */
  port: MessagePortMain
  views: StillView[]
  /** A view moved or resized (the window, the drawer, the chat's side): its picture is wrong */
  moved: () => void
}

/** The pictures under one window's sheet; the window (window.ts) says when. */
export class SheetStills {
  /** The pictures drawn under the sheet, or on their way there */
  private shown: Shown | null = null
  /** Bumped by every new set of pictures and every drop, so late work for an old set stops */
  private generation = 0

  constructor(private readonly chrome: WebContents) {}

  /**
   * Pictures `views` (bottom to top) and has the chrome draw them where they are. True once
   * they're on screen. False when they aren't all, in time (a capture failed, came back empty
   * or hung, or they were let go meanwhile): then none are left drawn.
   */
  async show(views: StillView[]): Promise<boolean> {
    this.drop(false)
    const generation = this.generation
    const current = () => generation === this.generation
    const { port1: port, port2 } = new MessageChannelMain()
    const shown: Shown = { port, views, moved: () => this.drop(true) }
    this.shown = shown
    for (const { view } of views) view.on('bounds-changed', shown.moved)
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(resolve, STILLS_WAIT_MS, false)
    })
    const painted = new Promise<boolean>((resolve) => {
      port.on('message', ({ data }) => resolve((data as SheetStillsAnswer).type === 'painted'))
      // The chrome let them go, as told or of its own accord (its window resized, its
      // appearance changed).
      port.on('close', () => {
        resolve(false)
        if (this.shown === shown) {
          this.generation++
          this.forget(shown)
        }
        port.close()
      })
    })
    port.start()
    this.chrome.postMessage(Events.sheetStills, null, [port2])
    // All at once: each view's capture and encoding, then one message for the chrome.
    const drawn = Promise.all(views.map((view) => picture(view, current))).then((stills) => {
      if (!current() || !stills.every((still) => still !== null)) return false
      port.postMessage({ type: 'show', stills } satisfies SheetStillsMessage)
      return painted
    })
    const ok = await Promise.race([drawn, late])
    clearTimeout(timer)
    if (ok && current()) return true
    if (current()) this.drop(false)
    return false
  }

  /**
   * The views are back over their pictures: those go once each view has drawn again (or after
   * DRAWN_MS), so the window doesn't show through as they come back. A view that didn't come
   * back (the chat hidden meanwhile) would leave its picture in sight: then they fade now.
   */
  async dropUnder() {
    const shown = this.shown
    if (!shown) return
    const generation = this.generation
    const back = shown.views.every(
      ({ view }) => view.getVisible() && !view.webContents.isDestroyed(),
    )
    if (!back) return this.drop(true)
    await Promise.all(shown.views.map(({ view }) => drawnAgain(view.webContents)))
    if (generation === this.generation) this.drop(false)
  }

  /**
   * Lets the pictures go: at once (the views are back over them), or fading out (the window
   * under the sheet changed, so they no longer match it).
   */
  drop(fade: boolean) {
    this.generation++
    const shown = this.shown
    if (!shown) return
    this.forget(shown)
    // The chrome closes the port once they're gone; this end closes with it.
    shown.port.postMessage({ type: 'drop', fade } satisfies SheetStillsMessage)
  }

  private forget(shown: Shown) {
    this.shown = null
    for (const { view } of shown.views) view.off('bounds-changed', shown.moved)
  }
}

/**
 * A view's picture, from the frame it shows now, encoded no more than it has to be: null when
 * it can't be had, or is no longer wanted by the time it comes.
 */
async function picture(
  { view, rect, opaque, crop }: StillView,
  current: () => boolean,
): Promise<SheetStill | null> {
  const wc = view.webContents
  if (wc.isDestroyed()) return null
  const image = await wc.capturePage(crop).catch(() => null)
  if (!image || image.isEmpty() || !current()) return null
  if (opaque) return { rect, type: 'image/jpeg', data: image.toJPEG(STILLS_JPEG_QUALITY) }
  // guard-ok no-encoding-on-main: only a small view with see-through corners
  return { rect, type: 'image/png', data: image.toPNG() }
}

/** Waits for a view's page to draw two more frames, or DRAWN_MS: it's on screen again. */
async function drawnAgain(wc: WebContents) {
  if (wc.isDestroyed()) return
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, DRAWN_MS)
  })
  const drawn = wc.executeJavaScriptInIsolatedWorld(GUI_WORLD, [{ code: TWO_FRAMES }]).then(
    () => undefined,
    () => undefined,
  )
  await Promise.race([drawn, late])
  clearTimeout(timer)
}
