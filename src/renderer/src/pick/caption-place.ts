import type { Rect } from '../../../shared/types'

/** The caption's widest, and about its height for a line or two */
export const CAPTION_WIDTH = 280
export const CAPTION_HEIGHT = 64
/** Between the outline and the caption: 8px clear of the outline's 4px ring */
const CAPTION_GAP = 12
/** Between the caption and the view's edges */
const CAPTION_EDGE = 8

/**
 * Under what's pointed at, like a tooltip, so it never hides the controls beside it (often the
 * walkthrough's next step); over it when there's no room under. It keeps clear of the
 * outline's ring and inside the view.
 */
export function captionPlace(rect: Rect | null, view: { width: number; height: number }) {
  if (!rect) return { top: 12, left: 12 }
  const { width, height } = view
  const x = Math.min(
    Math.max(CAPTION_EDGE, rect.x),
    Math.max(CAPTION_EDGE, width - CAPTION_WIDTH - CAPTION_EDGE),
  )
  const below = height - CAPTION_EDGE - (rect.y + rect.height + CAPTION_GAP)
  const above = rect.y - CAPTION_GAP - CAPTION_EDGE
  if (below >= CAPTION_HEIGHT || (below >= above && below > 0))
    return { top: rect.y + rect.height + CAPTION_GAP, left: x }
  if (above >= CAPTION_HEIGHT) return { bottom: height - rect.y + CAPTION_GAP, left: x }
  // Bigger than the view: inside its top edge.
  return { top: Math.max(CAPTION_EDGE, rect.y + CAPTION_GAP), left: x }
}
