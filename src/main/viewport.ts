import { type Camera, clampZoom, zoomAbout } from '../shared/camera'
import { FRAME_LABEL_HEIGHT, frameFitScale } from '../shared/layout'
import { type Rect, type Viewport, viewportSpec } from '../shared/types'
import type { Inspector } from './inspector'

/** What an emulated phone or tablet reports to `navigator.maxTouchPoints`. */
const TOUCH_POINTS = 5

/** A device frame's page: laid out at its CSS size, drawn `scale` times that on screen. */
export interface Emulation {
  width: number
  height: number
  scale: number
  mobile: boolean
}

/**
 * Where the preview looks: the page point at the top-left of the visible canvas (in page CSS
 * pixels), and how large the page is drawn (view pixels per CSS pixel). The same camera as
 * the design board's, in page pixels instead of board pixels.
 */
export type PreviewCamera = Camera

/**
 * Where the preview goes for a viewport and a camera. Desktop fills the canvas at 100% (the
 * page laid out at the canvas's size); zoomed in, it lays out at the canvas's size still and
 * is drawn larger, panned with the camera. A device frame lays out at its own CSS size, and
 * at its fit scale sits centered under its label; zoomed in past that, it is drawn larger
 * than the canvas and panned. `visible` is what is in sight; the rest of `bounds` is clipped.
 */
export interface PreviewPlacement {
  /** The page's layout size, in CSS pixels */
  page: { width: number; height: number }
  /** How large the page is drawn: view pixels per CSS pixel */
  scale: number
  /** The preview view, in window coordinates: page size × scale, offset by the camera */
  bounds: Rect
  /** What is in sight of `area` (the canvas, less the rulers), in window coordinates */
  visible: Rect
  /** What the page lays out with; null when it fills the view (Desktop at 100%) */
  emulation: Emulation | null
  /** The device frame's viewport, or null for Desktop */
  frame: Viewport | null
  /** The view is drawn past `area`, so it has to be clipped to it */
  clipped: boolean
  /** The camera is the fitting one: the view follows the area as it resizes */
  fit: boolean
  /** The camera is not fitting: the chrome shows the percent even above 100% */
  zoomed: boolean
  /** The camera used, clamped to the area */
  camera: PreviewCamera
}

const frameSize = (viewport: Viewport) => viewportSpec(viewport).size

/** A page's layout size: a device frame's own, or the canvas's for Desktop. */
function pageSize(viewport: Viewport, area: Rect) {
  return (
    frameSize(viewport) ?? {
      width: Math.max(1, Math.round(area.width)),
      height: Math.max(1, Math.round(area.height)),
    }
  )
}

/**
 * The camera that fits `viewport` in `area`: Desktop fills it at 100%; a device frame sits
 * centered under its label at the largest scale that fits (the same place `placeFrame` gives).
 */
export function fitPreviewCamera(viewport: Viewport, area: Rect): PreviewCamera {
  const size = frameSize(viewport)
  if (!size) return { x: 0, y: 0, zoom: 1 }
  const zoom = frameFitScale(size, area)
  const width = Math.round(size.width * zoom)
  const height = Math.round(size.height * zoom)
  const left = (area.width - width) / 2
  const top = FRAME_LABEL_HEIGHT + (area.height - FRAME_LABEL_HEIGHT - height) / 2
  return { x: -left / zoom, y: -top / zoom, zoom }
}

/** How much of the page stays in sight while panning: at least this many view pixels... */
const PAN_KEEP_MIN = 96
/** ...or this share of the page when that is more, so a big page can't be dragged out of view. */
const PAN_KEEP_SHARE = 0.25

/** The part of a page drawn `drawn` view pixels long that must stay in sight when panned. */
function panKeep(drawn: number) {
  return Math.min(drawn, Math.max(PAN_KEEP_MIN, drawn * PAN_KEEP_SHARE))
}

/**
 * `camera` kept in reach of the canvas: the page may be panned anywhere (centered, aside to
 * clear the floating chat, or around when larger than the canvas) as long as some of it stays
 * in sight on each axis (a quarter of it, or 96px when that is less; all of it when it is
 * smaller than that). It can never be dragged wholly out of view. Zoom stays in the camera's
 * range.
 */
export function clampPreviewCamera(
  viewport: Viewport,
  area: Rect,
  camera: PreviewCamera,
): PreviewCamera {
  const page = pageSize(viewport, area)
  const zoom = clampZoom(camera.zoom)
  const axis = (value: number, pageLength: number, areaLength: number) => {
    const drawn = pageLength * zoom
    const keep = panKeep(drawn)
    // The page's near edge is at -value * zoom from the canvas's, its far edge that plus
    // `drawn`; the canvas [0, areaLength] must overlap the page by at least `keep`.
    const min = (keep - areaLength) / zoom
    const max = (pageLength * zoom - keep) / zoom
    return Math.min(Math.max(value, min), max) || 0
  }
  return {
    x: axis(camera.x, page.width, area.width),
    y: axis(camera.y, page.height, area.height),
    zoom,
  }
}

/** `camera` within a hair of fitting `area`, so it can follow it as it resizes. */
function isFitCamera(viewport: Viewport, area: Rect, camera: PreviewCamera) {
  const fit = fitPreviewCamera(viewport, area)
  return (
    Math.abs(camera.zoom - fit.zoom) < 0.0005 &&
    Math.abs(camera.x - fit.x) * camera.zoom < 0.5 &&
    Math.abs(camera.y - fit.y) * camera.zoom < 0.5
  )
}

/** The camera to draw `viewport` in `area` with: `stored`, clamped, or the fitting one for null. */
export function resolvePreviewCamera(
  viewport: Viewport,
  area: Rect,
  stored: PreviewCamera | null,
): { camera: PreviewCamera; fit: boolean } {
  const fit = fitPreviewCamera(viewport, area)
  if (!stored) return { camera: fit, fit: true }
  const camera = clampPreviewCamera(viewport, area, stored)
  return isFitCamera(viewport, area, camera) ? { camera: fit, fit: true } : { camera, fit: false }
}

/** Zoomed by `factor` around `at` (view pixels from the visible area's top-left), kept on the page. */
export function zoomPreviewCamera(
  viewport: Viewport,
  area: Rect,
  camera: PreviewCamera,
  factor: number,
  at: { x: number; y: number },
): PreviewCamera {
  return clampPreviewCamera(viewport, area, zoomAbout(camera, factor, at))
}

/** Dragged by (`dx`, `dy`) view pixels: the page follows the pointer, kept on the page. */
export function panPreviewCamera(
  viewport: Viewport,
  area: Rect,
  camera: PreviewCamera,
  dx: number,
  dy: number,
): PreviewCamera {
  return clampPreviewCamera(viewport, area, {
    x: camera.x - dx / camera.zoom,
    y: camera.y - dy / camera.zoom,
    zoom: camera.zoom,
  })
}

/** 100%, centered on the page (within the area): Desktop's fitting camera, a frame at its CSS size. */
export function actualSizePreviewCamera(viewport: Viewport, area: Rect): PreviewCamera {
  const page = pageSize(viewport, area)
  return clampPreviewCamera(viewport, area, {
    x: page.width / 2 - area.width / 2,
    y: page.height / 2 - area.height / 2,
    zoom: 1,
  })
}

/** `camera` once `from` is turned into `to`: as close in, the same part of the page in the middle. */
export function turnPreviewCamera(
  from: Viewport,
  to: Viewport,
  area: Rect,
  camera: PreviewCamera,
): PreviewCamera {
  const was = pageSize(from, area)
  const now = pageSize(to, area)
  const half = { x: area.width / 2 / camera.zoom, y: area.height / 2 / camera.zoom }
  return clampPreviewCamera(to, area, {
    x: ((camera.x + half.x) / was.width) * now.width - half.x,
    y: ((camera.y + half.y) / was.height) * now.height - half.y,
    zoom: camera.zoom,
  })
}

function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) }
}

/**
 * Where the preview goes in `area` (the canvas, less a docked chat and the rulers) for
 * `viewport` with `camera` (null: fitting the area). Desktop at 100% fills it; zoomed, the
 * page lays out at the area's size and is drawn at the zoom, as a device frame is at its own
 * size. `emulation` is what makes the page lay out at that size.
 */
export function placePreview(
  viewport: Viewport,
  area: Rect,
  camera: PreviewCamera | null = null,
): PreviewPlacement {
  const spec = viewportSpec(viewport)
  const size = spec.size
  const frame = size ? viewport : null
  const resolved = resolvePreviewCamera(viewport, area, camera)
  const view = resolved.camera
  const page = pageSize(viewport, area)
  const zoom = view.zoom
  const width = Math.max(1, Math.round(page.width * zoom))
  const height = Math.max(1, Math.round(page.height * zoom))
  const bounds = {
    x: Math.round(area.x - view.x * zoom),
    y: Math.round(area.y - view.y * zoom),
    width,
    height,
  }
  const inside =
    bounds.x >= Math.floor(area.x) &&
    bounds.y >= Math.floor(area.y) &&
    bounds.x + bounds.width <= Math.ceil(area.x + area.width) &&
    bounds.y + bounds.height <= Math.ceil(area.y + area.height)
  const clipped = !inside
  const raw = clipped ? intersect(bounds, area) : bounds
  const visible = {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.max(0, Math.round(raw.width)),
    height: Math.max(0, Math.round(raw.height)),
  }
  // Desktop at 100% lays out at the view's size (no emulation), panned or not; zoomed, it
  // lays out at the page's size and is drawn scaled. A device frame always lays out at its own.
  const emulation: Emulation | null = size
    ? { width: size.width, height: size.height, scale: zoom, mobile: spec.mobile }
    : Math.abs(zoom - 1) < 1e-9
      ? null
      : { width: page.width, height: page.height, scale: zoom, mobile: false }
  return {
    page,
    scale: zoom,
    bounds,
    visible,
    emulation,
    frame,
    clipped,
    fit: resolved.fit,
    zoomed: !resolved.fit,
    camera: view,
  }
}

const same = (a: Emulation | null, b: Emulation | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.width === b.width &&
    a.height === b.height &&
    a.scale === b.scale &&
    a.mobile === b.mobile)

/**
 * Keeps the preview's page at its viewport's size with Chromium's device emulation, over
 * the inspector's debugger session. The page lays out at the frame's CSS size and is drawn
 * at `scale` into a view that size times the scale (`dontSetVisibleSize`: the view's size
 * stays the layout's). Changes go through the inspector's lock, the newest one winning, so
 * they never land in the middle of a pick or an agent screenshot; one that emulates a width
 * of its own puts the user's viewport back with `restore`.
 *
 * Desktop's zoom is emulated the same way, rather than with Chromium's page zoom: that's
 * kept per host, and every project's dev server is on localhost, so tabs would share it.
 *
 * Phones and tablets are `mobile` (their `<meta name=viewport>` applies, scrollbars overlay)
 * and report a touch screen to media queries (`pointer: coarse`, `hover: none`) and
 * `maxTouchPoints`, held upright or on its side by which side is longer. The mouse stays a
 * mouse: turning it into touches would take away hover and break picking, which reads mouse
 * events.
 */
export class ViewportEmulation {
  /** What the page should have; null for none (Desktop). */
  private wanted: Emulation | null = null
  /** What this session last gave it. */
  private applied: Emulation | null = null
  private applying = false
  private disposed = false
  /**
   * Bumped when the page may have lost what `applied` says it has (inspector.ts's
   * `emulationLost`); `sent` is the count the last send covered.
   */
  private lost = 0
  private sent = 0
  /** Callers of `apply` waiting for the page to have the emulation they asked for. */
  private waiters: (() => void)[] = []
  /** Bumped each time a flush fails, so `apply` breaks out instead of retrying forever. */
  private failed = 0

  constructor(private readonly inspector: Inspector) {
    // Closing the session (the user opening the preview's DevTools can) drops the emulation.
    inspector.on('detach', () => {
      this.applied = null
      this.flush()
    })
    // A capture cut short leaves the page drawn at its clip and scale: sent again, even unchanged.
    inspector.on('emulationLost', () => {
      this.lost++
      this.flush()
    })
  }

  /**
   * How large the page is drawn: page coordinates (CSS pixels) times this are the preview
   * view's. 1 for Desktop at 100%.
   */
  get scale() {
    return this.applied?.scale ?? 1
  }

  /** The width the page lays out at now (CSS pixels); null when it fills the view (Desktop). */
  get width() {
    return this.applied?.width ?? null
  }

  set(emulation: Emulation | null) {
    this.wanted = emulation
    this.flush()
  }

  /**
   * Sets the emulation and resolves once the page has it (or the attempt fails), so the caller
   * can move the view's bounds in step with the scale the page is drawn at. While waiting, a
   * newer `apply` (or `set`) wins and the wait carries on until the page has that.
   */
  async apply(emulation: Emulation | null): Promise<void> {
    this.wanted = emulation
    const failures = this.failed
    this.flush()
    while (!this.disposed && (this.doubtful || !same(this.wanted, this.applied))) {
      if (!this.applying && this.failed !== failures) break
      await new Promise<void>((resolve) => this.waiters.push(resolve))
      if (this.failed === failures) this.flush()
    }
  }

  /** Inside the inspector's lock, after emulating something else: the user's viewport again. */
  async restore() {
    await this.send(this.wanted)
  }

  dispose() {
    this.disposed = true
    this.wake()
  }

  private wake() {
    if (this.waiters.length === 0) return
    const waiting = this.waiters
    this.waiters = []
    for (const resolve of waiting) resolve()
  }

  /** What the page has may not be `applied`. */
  private get doubtful() {
    return this.sent !== this.lost
  }

  private flush() {
    if (this.applying || this.disposed || (!this.doubtful && same(this.wanted, this.applied)))
      return
    this.applying = true
    this.inspector
      .exclusive(async () => {
        while (!this.disposed && (this.doubtful || !same(this.wanted, this.applied)))
          await this.send(this.wanted)
      })
      .catch((error: unknown) => {
        this.failed++
        console.error('[gui] viewport emulation failed', error)
      })
      .finally(() => {
        this.applying = false
        this.wake()
      })
  }

  /** Unlocked: callers hold the inspector's lock. */
  private async send(emulation: Emulation | null) {
    const lost = this.lost
    const touch = emulation?.mobile ?? false
    const touched = this.applied?.mobile ?? false
    if (emulation) {
      const { width, height, scale, mobile } = emulation
      await this.inspector.command('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        // The display's own density, so the page stays sharp at any scale.
        deviceScaleFactor: 0,
        mobile,
        scale,
        dontSetVisibleSize: true,
        ...(mobile && {
          screenOrientation:
            width > height
              ? { type: 'landscapePrimary', angle: 90 }
              : { type: 'portraitPrimary', angle: 0 },
        }),
      })
    } else {
      await this.inspector.command('Emulation.clearDeviceMetricsOverride')
    }
    if (touch !== touched) {
      await this.inspector.command('Emulation.setTouchEmulationEnabled', {
        enabled: touch,
        maxTouchPoints: TOUCH_POINTS,
      })
    }
    this.applied = emulation
    this.sent = lost
    this.wake()
  }
}
