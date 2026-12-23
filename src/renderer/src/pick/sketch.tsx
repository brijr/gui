import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { matchesShortcut } from '../../../shared/shortcuts'
import {
  extendStroke,
  type LiveStroke,
  SKETCH_INK,
  type SketchPoint,
  type SketchStroke,
  startStroke,
  strokeRoom,
} from '../../../shared/sketch'
import type { Rect } from '../../../shared/types'
import { cn } from '../lib/cn'
import { Check, Undo2 } from '../lib/icons'
import { Popover } from '../lib/surface'
import { IconButton } from '../lib/ui'
import { place } from './area'

/** The toolbar's height (h-9) */
const TOOLBAR_HEIGHT = 36
const TOOLBAR_GAP = 8
const TOOLBAR_EDGE = 8

/** Minimum pixel movement before recording the next sample point in a freehand stroke. */
const MIN_STEP_PX = 2.5

function strokeWidthFor(width: number, height: number) {
  return Math.max(2.5, Math.min(6, Math.min(width, height) * 0.016))
}

/** Smooth midpoint quadratic Bézier SVG path through normalized stroke points; a dot for one. */
function strokePath(points: readonly SketchPoint[], width: number, height: number) {
  const at = ({ x, y }: SketchPoint) => `${(x * width).toFixed(2)} ${(y * height).toFixed(2)}`
  let d = `M ${at(points[0])}`
  for (let i = 1; i < points.length - 1; i++) {
    const { x, y } = points[i]
    const next = points[i + 1]
    d += ` Q ${at(points[i])} ${at({ x: (x + next.x) / 2, y: (y + next.y) / 2 })}`
  }
  return `${d} L ${at(points[points.length - 1])}`
}

/** Strokes over a selected area, in the same place whether they're being drawn or done. */
export function RegionSketch({ rect, strokes }: { rect: Rect; strokes: readonly SketchStroke[] }) {
  const { width, height } = rect
  if (strokes.length === 0 || width <= 0 || height <= 0) return null
  const inkWidth = strokeWidthFor(width, height)
  return (
    <svg
      data-region-sketch=""
      aria-hidden="true"
      viewBox={`0 0 ${width} ${height}`}
      className="pointer-events-none absolute overflow-hidden rounded-sm"
      style={place(rect)}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {strokes.map((stroke, i) => {
        const d = strokePath(stroke.points, width, height)
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: strokes only come and go at the end.
          <g key={i}>
            <path d={d} stroke="rgba(255,255,255,0.78)" strokeWidth={inkWidth + 3} />
            <path d={d} stroke={SKETCH_INK.hex} strokeWidth={inkWidth} />
          </g>
        )
      })}
    </svg>
  )
}

/** Centered under the area, or over it, or inside its bottom edge; always whole in the view. */
function toolbarPlace(rect: Rect, room: { width: number; height: number }) {
  const center = rect.x + rect.width / 2
  const below = rect.y + rect.height + TOOLBAR_GAP
  const above = rect.y - TOOLBAR_GAP - TOOLBAR_HEIGHT
  const lowest = room.height - TOOLBAR_HEIGHT - TOOLBAR_EDGE
  const over = below > lowest && above >= TOOLBAR_EDGE
  return {
    left: center,
    top: over ? above : Math.max(TOOLBAR_EDGE, Math.min(below, lowest)),
    // Percentages are of the toolbar's own width.
    translate: `clamp(${TOOLBAR_EDGE - center}px, -50%, calc(${room.width - TOOLBAR_EDGE - center}px - 100%))`,
    transformOrigin: over ? 'bottom' : 'top',
  }
}

/**
 * Freehand drawing over a selected area in Design mode: the stroke under the hand, and a
 * toolbar with Undo and Done. Finished strokes are `strokes`, which the overlay draws. With
 * `open` off, only the toolbar is left, closing.
 */
export function RegionSketchEditor({
  open,
  number,
  rect,
  room,
  strokes,
  onChange,
  onDone,
}: {
  open: boolean
  number: number
  rect: Rect
  room: { width: number; height: number }
  strokes: readonly SketchStroke[]
  onChange: (next: SketchStroke[]) => void
  onDone: () => void
}) {
  const [live, setLive] = useState<LiveStroke | null>(null)
  /** `live` as the next pointer event needs it, before React has rendered the last one */
  const liveRef = useRef<LiveStroke | null>(null)
  const lastPxRef = useRef({ x: 0, y: 0 })
  const undoneRef = useRef<SketchStroke[]>([])
  const pointsLeft = strokeRoom(strokes)
  const full = pointsLeft === 0 && !live

  const draw = useCallback((stroke: LiveStroke | null) => {
    liveRef.current = stroke
    setLive(stroke)
  }, [])

  const undo = useCallback(() => {
    if (liveRef.current) return draw(null)
    const last = strokes.at(-1)
    if (!last) return
    undoneRef.current.push(last)
    onChange(strokes.slice(0, -1))
  }, [strokes, draw, onChange])

  const redo = useCallback(() => {
    if (liveRef.current) return
    const restored = undoneRef.current.pop()
    if (restored) onChange([...strokes, restored])
  }, [strokes, onChange])

  useEffect(() => {
    if (!open) return draw(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (matchesShortcut(event, 'redo')) redo()
      else if (matchesShortcut(event, 'undo')) undo()
      // Return on a button presses that button.
      else if (event.key === 'Enter' && !(event.target as Element).closest?.('button')) onDone()
      else return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, undo, redo, onDone, draw])

  const pointAt = (event: ReactPointerEvent<HTMLElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const x = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left))
    const y = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top))
    return { px: { x, y }, unit: { x: x / bounds.width, y: y / bounds.height } }
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    if (pointsLeft === 0) return
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic pointers in tests may decline capture.
    }
    const { px, unit } = pointAt(event)
    lastPxRef.current = px
    draw(startStroke(unit))
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!liveRef.current) return
    event.stopPropagation()
    const { px, unit } = pointAt(event)
    const last = lastPxRef.current
    if (Math.hypot(px.x - last.x, px.y - last.y) < MIN_STEP_PX) return
    lastPxRef.current = px
    draw(extendStroke(liveRef.current, unit, pointsLeft))
  }

  const finishStroke = (event: ReactPointerEvent<HTMLElement>) => {
    const done = liveRef.current
    if (!done) return
    event.stopPropagation()
    undoneRef.current = []
    draw(null)
    onChange([...strokes, { points: done.points }])
  }

  const stop = (event: ReactPointerEvent) => event.stopPropagation()

  return (
    <>
      {live && <RegionSketch rect={rect} strokes={[live]} />}
      {open && (
        <div
          role="img"
          data-sketch-surface={number}
          aria-label={`Draw on selected area ${number}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finishStroke}
          onPointerCancel={finishStroke}
          className={cn(
            'pointer-events-auto absolute rounded-sm ring-2 ring-accent/40',
            full ? 'cursor-not-allowed' : 'cursor-crosshair',
          )}
          style={place(rect)}
        />
      )}
      <Popover
        open={open}
        role="toolbar"
        aria-label={`Drawing tools for selected area ${number}`}
        data-sketch-toolbar=""
        onPointerDown={stop}
        onPointerMove={stop}
        onPointerUp={stop}
        // A click leaves the keyboard where it was, so Return still finishes the drawing.
        onMouseDown={(event) => event.preventDefault()}
        style={toolbarPlace(rect, room)}
        className="pointer-events-auto absolute z-20 h-9 w-max flex-row items-center gap-1 rounded-lg px-2"
      >
        {full && (
          <span role="status" className="px-1 text-caption text-muted select-none">
            Drawing is full
          </span>
        )}
        <IconButton
          data-sketch-undo=""
          icon={Undo2}
          size="xs"
          disabled={strokes.length === 0}
          label="Undo stroke"
          onClick={undo}
        />
        <IconButton
          data-sketch-done=""
          icon={Check}
          size="xs"
          label="Done drawing"
          onClick={onDone}
        />
      </Popover>
    </>
  )
}
