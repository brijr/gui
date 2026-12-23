import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  MAX_SKETCH_POINTS,
  MAX_SKETCH_STROKES,
  MAX_SKETCH_TOTAL_POINTS,
} from '../../../shared/bounded'
import { matchesShortcut } from '../../../shared/shortcuts'
import {
  SKETCH_COLORS,
  SKETCH_PALETTE,
  type SketchColor,
  type SketchPoint,
  type SketchStroke,
} from '../../../shared/sketch'
import type { Rect } from '../../../shared/types'
import { cn } from '../lib/cn'
import { Check, Trash2, Undo2 } from '../lib/icons'
import { IconButton } from '../lib/ui'

const TOOLBAR_WIDTH = 196
const TOOLBAR_HEIGHT = 36
const TOOLBAR_GAP = 8
const TOOLBAR_EDGE = 8

/** Minimum pixel movement before recording the next sample point in a freehand stroke. */
const MIN_STEP_PX = 2.5

function strokeWidthFor(width: number, height: number) {
  return Math.max(2.5, Math.min(6, Math.min(width, height) * 0.016))
}

/** Smooth midpoint quadratic Bézier SVG path through normalized stroke points. */
function strokePath(points: readonly SketchPoint[], width: number, height: number) {
  if (points.length === 0) return ''
  const x = (pt: SketchPoint) => (pt.x * width).toFixed(2)
  const y = (pt: SketchPoint) => (pt.y * height).toFixed(2)
  if (points.length === 2) {
    return `M ${x(points[0])} ${y(points[0])} L ${x(points[1])} ${y(points[1])}`
  }
  let d = `M ${x(points[0])} ${y(points[0])}`
  for (let i = 1; i < points.length - 1; i++) {
    const midX = (((points[i].x + points[i + 1].x) / 2) * width).toFixed(2)
    const midY = (((points[i].y + points[i + 1].y) / 2) * height).toFixed(2)
    d += ` Q ${x(points[i])} ${y(points[i])} ${midX} ${midY}`
  }
  const last = points[points.length - 1]
  return `${d} L ${x(last)} ${y(last)}`
}

function strokeKey(stroke: SketchStroke, occurrence: number) {
  const first = stroke.points[0]
  const last = stroke.points.at(-1)
  return `${stroke.color}:${stroke.points.length}:${first?.x ?? 0},${first?.y ?? 0}:${last?.x ?? 0},${last?.y ?? 0}:${occurrence}`
}

/**
 * Crisp vector rendering of saved strokes inside a selected area outline. Scales cleanly with
 * preview zoom and scroll without re-allocating a canvas per region.
 */
export function RegionSketchSvg({
  strokes,
  width,
  height,
}: {
  strokes: readonly SketchStroke[]
  width: number
  height: number
}) {
  if (strokes.length === 0 || width <= 0 || height <= 0) return null
  const inkWidth = strokeWidthFor(width, height)
  const haloWidth = inkWidth + 3
  const seen = new Map<string, number>()
  return (
    <svg
      data-region-sketch=""
      aria-hidden="true"
      viewBox={`0 0 ${width} ${height}`}
      className="pointer-events-none absolute inset-0 size-full overflow-hidden rounded-sm"
    >
      {strokes.map((stroke) => {
        const hex = SKETCH_PALETTE[stroke.color].hex
        const baseKey = strokeKey(stroke, 0)
        const occurrence = seen.get(baseKey) ?? 0
        seen.set(baseKey, occurrence + 1)
        const key = strokeKey(stroke, occurrence)
        if (stroke.points.length === 1) {
          const pt = stroke.points[0]
          const cx = pt.x * width
          const cy = pt.y * height
          return (
            <g key={key}>
              <circle cx={cx} cy={cy} r={haloWidth / 2} fill="rgba(255,255,255,0.78)" />
              <circle cx={cx} cy={cy} r={inkWidth / 2} fill={hex} />
            </g>
          )
        }
        const d = strokePath(stroke.points, width, height)
        return (
          <g key={key}>
            <path
              d={d}
              fill="none"
              stroke="rgba(255,255,255,0.78)"
              strokeWidth={haloWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d={d}
              fill="none"
              stroke={hex}
              strokeWidth={inkWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        )
      })}
    </svg>
  )
}

/** Paints only the single active stroke while dragging (committed strokes live in SVG beneath). */
function drawLiveStroke(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  stroke: SketchStroke | null,
) {
  ctx.clearRect(0, 0, width, height)
  if (!stroke || stroke.points.length === 0) return
  const inkWidth = strokeWidthFor(width, height)
  const haloWidth = inkWidth + 3
  const hex = SKETCH_PALETTE[stroke.color].hex
  if (stroke.points.length === 1) {
    const pt = stroke.points[0]
    const x = pt.x * width
    const y = pt.y * height
    ctx.beginPath()
    ctx.arc(x, y, haloWidth / 2, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(255,255,255,0.78)'
    ctx.fill()
    ctx.beginPath()
    ctx.arc(x, y, inkWidth / 2, 0, Math.PI * 2)
    ctx.fillStyle = hex
    ctx.fill()
    return
  }
  const trace = () => {
    const pts = stroke.points
    ctx.beginPath()
    ctx.moveTo(pts[0].x * width, pts[0].y * height)
    if (pts.length === 2) {
      ctx.lineTo(pts[1].x * width, pts[1].y * height)
      return
    }
    for (let i = 1; i < pts.length - 1; i++) {
      const midX = ((pts[i].x + pts[i + 1].x) / 2) * width
      const midY = ((pts[i].y + pts[i + 1].y) / 2) * height
      ctx.quadraticCurveTo(pts[i].x * width, pts[i].y * height, midX, midY)
    }
    const last = pts[pts.length - 1]
    ctx.lineTo(last.x * width, last.y * height)
  }
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  trace()
  ctx.strokeStyle = 'rgba(255,255,255,0.78)'
  ctx.lineWidth = haloWidth
  ctx.stroke()
  trace()
  ctx.strokeStyle = hex
  ctx.lineWidth = inkWidth
  ctx.stroke()
}

function toolbarPlace(rect: Rect, room: { width: number; height: number }) {
  const left = Math.min(
    Math.max(TOOLBAR_EDGE, rect.x + rect.width / 2 - TOOLBAR_WIDTH / 2),
    Math.max(TOOLBAR_EDGE, room.width - TOOLBAR_WIDTH - TOOLBAR_EDGE),
  )
  const below = rect.y + rect.height + TOOLBAR_GAP
  if (below + TOOLBAR_HEIGHT <= room.height - TOOLBAR_EDGE) return { top: below, left }
  const above = rect.y - TOOLBAR_GAP - TOOLBAR_HEIGHT
  if (above >= TOOLBAR_EDGE) return { top: above, left }
  return { top: Math.max(TOOLBAR_EDGE, room.height - TOOLBAR_HEIGHT - TOOLBAR_EDGE), left }
}

/**
 * Interactive freehand sketch surface overlaid directly on a selected area in Design mode.
 * Committed strokes render via `RegionSketchSvg` (identical to idle state, zero flicker on exit),
 * while the active stroke paints imperatively onto a `<canvas>` at 60/120 fps.
 */
export function RegionSketchEditor({
  number,
  rect,
  room,
  strokes,
  onChange,
  onDone,
}: {
  number: number
  rect: Rect
  room: { width: number; height: number }
  strokes: readonly SketchStroke[]
  onChange: (next: SketchStroke[]) => void
  onDone: () => void
}) {
  const [color, setColor] = useState<SketchColor>('red')
  const [localStrokes, setLocalStrokes] = useState<SketchStroke[]>(() => [...strokes])
  const strokesRef = useRef<SketchStroke[]>(localStrokes)
  strokesRef.current = localStrokes
  const undoneRef = useRef<SketchStroke[]>([])
  const liveRef = useRef<SketchStroke | null>(null)
  const lastPxRef = useRef<{ x: number; y: number } | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  // Sync external stroke updates (e.g. if main normalized/reset them) when not mid-stroke.
  useEffect(() => {
    if (!liveRef.current) setLocalStrokes([...strokes])
  }, [strokes])

  const repaintLive = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = Math.max(1, window.devicePixelRatio || 1)
    const w = Math.max(1, Math.round(rect.width))
    const h = Math.max(1, Math.round(rect.height))
    const targetW = Math.round(w * dpr)
    const targetH = Math.round(h * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    drawLiveStroke(ctx, w, h, liveRef.current)
  }, [rect.width, rect.height])

  useLayoutEffect(() => {
    repaintLive()
  }, [repaintLive])

  const totalPoints = (list: readonly SketchStroke[]) =>
    list.reduce((sum, stroke) => sum + stroke.points.length, 0)

  const commit = useCallback(
    (next: SketchStroke[]) => {
      strokesRef.current = next
      setLocalStrokes(next)
      onChange(next)
    },
    [onChange],
  )

  const undo = useCallback(() => {
    if (liveRef.current) {
      liveRef.current = null
      lastPxRef.current = null
      repaintLive()
      return
    }
    const popped = strokesRef.current.at(-1)
    if (!popped) return
    undoneRef.current.push(popped)
    commit(strokesRef.current.slice(0, -1))
  }, [commit, repaintLive])

  const redo = useCallback(() => {
    if (liveRef.current) return
    const restored = undoneRef.current.pop()
    if (!restored) return
    commit([...strokesRef.current, restored])
  }, [commit])

  const clear = useCallback(() => {
    if (strokesRef.current.length === 0 && !liveRef.current) return
    liveRef.current = null
    lastPxRef.current = null
    undoneRef.current = []
    repaintLive()
    commit([])
  }, [commit, repaintLive])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (matchesShortcut(event, 'redo')) {
        event.preventDefault()
        event.stopPropagation()
        redo()
      } else if (matchesShortcut(event, 'undo')) {
        event.preventDefault()
        event.stopPropagation()
        undo()
      } else if (event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        onDone()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [undo, redo, onDone])

  const toUnit = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ): { pt: SketchPoint; px: number; py: number } => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const px = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left))
    const py = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top))
    return {
      pt: {
        x: bounds.width > 0 ? px / bounds.width : 0,
        y: bounds.height > 0 ? py / bounds.height : 0,
      },
      px,
      py,
    }
  }

  const finishStroke = () => {
    const active = liveRef.current
    liveRef.current = null
    lastPxRef.current = null
    repaintLive()
    if (!active || active.points.length === 0) return
    undoneRef.current = []
    commit([...strokesRef.current, active])
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    if (
      strokesRef.current.length >= MAX_SKETCH_STROKES ||
      totalPoints(strokesRef.current) >= MAX_SKETCH_TOTAL_POINTS
    ) {
      return
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic pointers in tests may decline capture.
    }
    const { pt, px, py } = toUnit(event)
    liveRef.current = { color, points: [pt] }
    lastPxRef.current = { x: px, y: py }
    repaintLive()
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!liveRef.current) return
    event.stopPropagation()
    const { pt, px, py } = toUnit(event)
    const last = lastPxRef.current
    if (last && Math.hypot(px - last.x, py - last.y) < MIN_STEP_PX) return
    const budget = MAX_SKETCH_TOTAL_POINTS - totalPoints(strokesRef.current)
    if (liveRef.current.points.length >= Math.min(MAX_SKETCH_POINTS, budget)) return
    liveRef.current.points.push(pt)
    lastPxRef.current = { x: px, y: py }
    repaintLive()
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!liveRef.current) return
    event.stopPropagation()
    finishStroke()
  }

  const stop = (event: ReactPointerEvent) => event.stopPropagation()
  const hasStrokes = localStrokes.length > 0

  return (
    <>
      <div
        className="pointer-events-none absolute"
        style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
      >
        <RegionSketchSvg strokes={localStrokes} width={rect.width} height={rect.height} />
      </div>
      <canvas
        ref={canvasRef}
        data-sketch-canvas={number}
        aria-label={`Draw annotations on selected area ${number}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={finishStroke}
        className="pointer-events-auto absolute cursor-crosshair rounded-sm ring-2 ring-accent/40"
        style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
      />
      <div
        role="toolbar"
        aria-label={`Drawing tools for selected area ${number}`}
        data-sketch-toolbar=""
        onPointerDown={stop}
        onPointerMove={stop}
        onPointerUp={stop}
        style={toolbarPlace(rect, room)}
        className="pointer-events-auto absolute z-20 flex h-9 items-center gap-1 rounded-lg border border-line bg-overlay px-2 shadow-popover motion-safe:animate-row-in motion-reduce:animate-row-fade"
      >
        <div className="flex items-center gap-1.5 pr-1">
          {SKETCH_COLORS.map((id) => {
            const spec = SKETCH_PALETTE[id]
            const active = color === id
            return (
              <button
                key={id}
                type="button"
                data-sketch-color={id}
                aria-label={`${spec.label} ink`}
                aria-pressed={active}
                title={spec.label}
                onClick={() => setColor(id)}
                className={cn(
                  'size-4 cursor-pointer rounded-full transition-transform motion-safe:hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
                  active && 'ring-2 ring-fg ring-offset-2 ring-offset-overlay',
                )}
                style={{ backgroundColor: spec.hex }}
              />
            )
          })}
        </div>
        <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-line" />
        <IconButton
          data-sketch-undo=""
          icon={Undo2}
          size="xs"
          disabled={!hasStrokes}
          label="Undo stroke"
          title="Undo stroke"
          onClick={undo}
        />
        <IconButton
          data-sketch-clear=""
          icon={Trash2}
          size="xs"
          disabled={!hasStrokes}
          label="Clear drawing"
          title="Clear drawing"
          onClick={clear}
        />
        <IconButton
          data-sketch-done=""
          icon={Check}
          size="xs"
          label="Done drawing"
          title="Done drawing"
          onClick={onDone}
        />
      </div>
    </>
  )
}
