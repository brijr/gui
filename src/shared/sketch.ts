import { MAX_SKETCH_POINTS, MAX_SKETCH_STROKES, MAX_SKETCH_TOTAL_POINTS } from './bounded'

/** High-contrast ink colors available when sketching over a selected area. */
export const SKETCH_COLORS = ['red', 'blue', 'amber', 'green'] as const
export type SketchColor = (typeof SKETCH_COLORS)[number]

export interface SketchColorSpec {
  readonly id: SketchColor
  readonly label: string
  readonly hex: string
  readonly rgb: readonly [number, number, number]
}

export const SKETCH_PALETTE: Record<SketchColor, SketchColorSpec> = {
  red: { id: 'red', label: 'Red', hex: '#ef4444', rgb: [239, 68, 68] },
  blue: { id: 'blue', label: 'Blue', hex: '#3b82f6', rgb: [59, 130, 246] },
  amber: { id: 'amber', label: 'Amber', hex: '#f59e0b', rgb: [245, 158, 11] },
  green: { id: 'green', label: 'Green', hex: '#22c55e', rgb: [34, 197, 94] },
}

export interface SketchPoint {
  /** Normalized horizontal coordinate in [0, 1] within the selected area's rect. */
  x: number
  /** Normalized vertical coordinate in [0, 1] within the selected area's rect. */
  y: number
}

export interface SketchStroke {
  color: SketchColor
  points: SketchPoint[]
}

const VALID_COLORS = new Set<string>(SKETCH_COLORS)

export function isSketchColor(value: unknown): value is SketchColor {
  return typeof value === 'string' && VALID_COLORS.has(value)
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
    const candidate = entry as { color?: unknown; points?: unknown }
    if (!Array.isArray(candidate.points) || candidate.points.length === 0) continue
    const color: SketchColor = isSketchColor(candidate.color) ? candidate.color : 'red'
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
    strokes.push({ color, points })
  }
  return strokes.length ? strokes : undefined
}

export function sameSketch(
  a: readonly SketchStroke[] | undefined,
  b: readonly SketchStroke[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const sa = a[i]
    const sb = b[i]
    if (sa.color !== sb.color || sa.points.length !== sb.points.length) return false
    for (let j = 0; j < sa.points.length; j++) {
      if (sa.points[j].x !== sb.points[j].x || sa.points[j].y !== sb.points[j].y) return false
    }
  }
  return true
}
