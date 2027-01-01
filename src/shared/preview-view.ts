// Its own module, like preview-text.ts: the preview's preload builds as one file.

/**
 * Preview → main, from the preview's own preload (src/preload/preview.ts): the user's zoom
 * and pan gestures over the app's page, applied to the preview's camera, and the keys it hears.
 */
export const PreviewView = {
  /** (wheel: PreviewWheel): Ctrl/⌘ + wheel (or a trackpad pinch) over the page */
  wheel: 'preview-view:wheel',
  /** (pan: PreviewPan): the middle button dragging the page around */
  pan: 'preview-view:pan',
  /** A key pressed with Ctrl or ⌘ has reached the page (src/main/stuck-keys.ts) */
  keyHeard: 'preview-view:key-heard',
  /** The page wrote itself anew (`document.open`), which took the preload's listeners away */
  keysUnheard: 'preview-view:keys-unheard',
} as const

export interface PreviewWheel {
  /** Wheel delta, in pixels */
  deltaY: number
  ctrlKey: boolean
  metaKey: boolean
  /** The pointer, in the page's CSS pixels */
  x: number
  y: number
}

export interface PreviewPan {
  phase: 'start' | 'move' | 'end'
  /** Movement since the last move, in screen pixels */
  dx: number
  dy: number
}
