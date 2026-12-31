/**
 * A canvas camera, shared by the design board and the preview: the world point at the view's
 * top-left corner and how large the world is drawn. The world is board pixels on a canvas,
 * and page CSS pixels in the preview.
 */
export interface Camera {
  /** The world point at the view's top-left corner */
  x: number
  y: number
  /** View pixels per world pixel */
  zoom: number
}

/** The farthest a camera zooms out, and the closest it zooms in. */
export const ZOOM_MIN = 0.05
export const ZOOM_MAX = 2

export const clampZoom = (zoom: number, min = ZOOM_MIN) => Math.min(ZOOM_MAX, Math.max(min, zoom))

/** Each + or − step, with ⌘ or without. */
export const ZOOM_STEP = 1.25

/** A pinch's ⌃-wheel deltas are small; a mouse wheel's are ~100 a notch. One notch, one step. */
export const PINCH_DELTA_MAX = 22

/**
 * How much a wheel event zooms: ⌘-wheel or a pinch (which arrives as ⌃-wheel) zooms; anything
 * else is 1. A mouse wheel with ⌃ held turns in big notches: each is one step, as ⌘+ is.
 */
export function wheelZoomFactor(deltaY: number, ctrlKey: boolean, metaKey: boolean) {
  if (!ctrlKey && !metaKey) return 1
  const delta = ctrlKey ? Math.max(-PINCH_DELTA_MAX, Math.min(PINCH_DELTA_MAX, deltaY)) : deltaY
  return Math.exp(-delta * (ctrlKey ? 0.01 : 0.002))
}

/** The camera at `zoom` that shows `point` at view point `at`. */
export function cameraAt<P extends { x: number; y: number }, A extends { x: number; y: number }>(
  point: P,
  at: A,
  zoom: number,
): Camera {
  return { x: point.x - at.x / zoom, y: point.y - at.y / zoom, zoom }
}

/**
 * Zoomed by `factor` (out to `min` at the farthest, or to where it is already) around `at`:
 * what's under it stays under it.
 */
export function zoomAbout(
  camera: Camera,
  factor: number,
  at: { x: number; y: number },
  min = ZOOM_MIN,
): Camera {
  const point = { x: camera.x + at.x / camera.zoom, y: camera.y + at.y / camera.zoom }
  return cameraAt(point, at, clampZoom(camera.zoom * factor, Math.min(min, camera.zoom)))
}

/** Panned by `delta` view pixels: the camera moves the other way, at the zoom there is. */
export function scrollBy(camera: Camera, delta: { x: number; y: number }): Camera {
  return {
    x: camera.x + delta.x / camera.zoom,
    y: camera.y + delta.y / camera.zoom,
    zoom: camera.zoom,
  }
}
