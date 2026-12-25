import { MAX_SKETCH_POINTS, MAX_SKETCH_STROKES, MAX_SKETCH_TOTAL_POINTS } from './bounded'

/** The one ink: red, which a white edge keeps readable on any page. */
export const SKETCH_INK = { hex: '#ef4444', rgb: [239, 68, 68] } as const

export interface SketchPoint {
  /** Normalized horizontal coordinate in [0, 1] within the selected area's rect. */
  x: number
  /** Normalized vertical coordinate in [0, 1] within the selected area's rect. */
  y: number
}

export interface SketchStroke {
  points: SketchPoint[]
}

/** Rounds to 4 decimal places (0.01% of area size) to keep IPC payloads small and deterministic. */
const clampUnit = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000

/**
 * Validates and bounds freehand strokes drawn on a selected area. Coordinates are clamped to
 * [0, 1], stroke and point counts follow `src/shared/bounded.ts`, and empty input becomes undefined.
 */
export function normalizeSketch(raw: unknown): SketchStroke[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const strokes: SketchStroke[] = []
  let totalPoints = 0
  for (const entry of raw) {
    if (strokes.length >= MAX_SKETCH_STROKES || totalPoints >= MAX_SKETCH_TOTAL_POINTS) break
    if (!entry || typeof entry !== 'object') continue
    const candidate = entry as { points?: unknown }
    if (!Array.isArray(candidate.points) || candidate.points.length === 0) continue
    const points: SketchPoint[] = []
    const room = Math.min(MAX_SKETCH_POINTS, MAX_SKETCH_TOTAL_POINTS - totalPoints)
    for (const pt of candidate.points) {
      if (points.length >= room) break
      if (!pt || typeof pt !== 'object') continue
      const { x, y } = pt as { x?: unknown; y?: unknown }
      if (typeof x !== 'number' || typeof y !== 'number') continue
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      const next = { x: clampUnit(x), y: clampUnit(y) }
      const prev = points.at(-1)
      if (prev && prev.x === next.x && prev.y === next.y) continue
      points.push(next)
    }
    if (points.length === 0) continue
    totalPoints += points.length
    strokes.push({ points })
  }
  return strokes.length ? strokes : undefined
}

export function sameSketch(
  a: readonly SketchStroke[] | undefined,
  b: readonly SketchStroke[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every(({ points }, i) => {
    const other = b[i].points
    return (
      points.length === other.length &&
      points.every((pt, j) => pt.x === other[j].x && pt.y === other[j].y)
    )
  })
}

/** Points a new stroke needs left, so that thinning it (`extendStroke`) still leaves its shape. */
const MIN_STROKE_ROOM = 100

/** The points a new stroke on `strokes` may take; 0 when the drawing is full. */
export function strokeRoom(strokes: readonly SketchStroke[]): number {
  if (strokes.length >= MAX_SKETCH_STROKES) return 0
  const left = MAX_SKETCH_TOTAL_POINTS - strokes.reduce((sum, each) => sum + each.points.length, 0)
  return left < MIN_STROKE_ROOM ? 0 : Math.min(MAX_SKETCH_POINTS, left)
}

/** A stroke still being drawn. It keeps one point in `every`, and always the latest. */
export interface LiveStroke extends SketchStroke {
  every: number
  /** Points taken since the last one kept */
  passed: number
}

export const startStroke = (point: SketchPoint): LiveStroke => ({
  points: [point],
  every: 1,
  passed: 0,
})

/**
 * `stroke` drawn on to `point`, within `room` points. When it's out of room it keeps every
 * other point, evenly along its whole length, so it never stops under the hand.
 */
export function extendStroke(stroke: LiveStroke, point: SketchPoint, room: number): LiveStroke {
  let { every } = stroke
  // The last point is only where the hand was, until `every` have gone by.
  const kept = stroke.passed === 0 ? stroke.points : stroke.points.slice(0, -1)
  let points = [...kept, point]
  let passed = (stroke.passed + 1) % every
  if (points.length >= room) {
    // From the start, so the first point stays; the latest does too, even out of step.
    const last = points.length - 1
    points = points.filter((_, i) => i % 2 === 0 || i === last)
    // The latest point's distance from the last kept one, which was dropped if it was odd.
    const keptIndex = passed === 0 ? last : last - 1
    if (keptIndex % 2 === 1) passed += every
    every *= 2
  }
  return { points, every, passed }
}
