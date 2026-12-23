import { describe, expect, test } from 'bun:test'
import { buildFeedbackPayload } from '../src/main/outside-feedback'
import { describeSelection } from '../src/main/prompt'
import {
  drawSketchOnBitmap,
  sketchStrokeRadius,
  smoothStrokeCoords,
} from '../src/main/region-sketch'
import {
  MAX_SKETCH_POINTS,
  MAX_SKETCH_STROKES,
  MAX_SKETCH_TOTAL_POINTS,
} from '../src/shared/bounded'
import {
  extendStroke,
  type LiveStroke,
  normalizeSketch,
  SKETCH_INK,
  type SketchStroke,
  sameSketch,
  startStroke,
  strokeRoom,
} from '../src/shared/sketch'
import type { RegionContext } from '../src/shared/types'

function makeRegion(overrides: Partial<RegionContext> = {}): RegionContext {
  return {
    kind: 'region',
    id: 'reg-1',
    url: 'http://127.0.0.1:5173/',
    viewport: { width: 1280, height: 800 },
    rect: { x: 20, y: 40, width: 320, height: 180 },
    screenshot: 'data:image/png;base64,iVBORw0KGgo=',
    container: {
      tag: 'section',
      selector: 'main > section',
      componentStack: ['Hero'],
      source: { file: 'src/Hero.tsx', line: 12, approximate: false },
    },
    ...overrides,
  }
}

describe('normalizeSketch', () => {
  test('returns undefined for empty or invalid input', () => {
    expect(normalizeSketch(undefined)).toBeUndefined()
    expect(normalizeSketch(null)).toBeUndefined()
    expect(normalizeSketch([])).toBeUndefined()
    expect(normalizeSketch('not-an-array')).toBeUndefined()
    expect(normalizeSketch([{ points: [] }])).toBeUndefined()
    expect(normalizeSketch([{ points: [{ x: Number.NaN, y: 0.5 }] }])).toBeUndefined()
  })

  test('clamps coordinates to [0, 1], drops anything else, and dedupes consecutive duplicates', () => {
    const out = normalizeSketch([
      {
        color: 'neon-purple',
        points: [
          { x: -0.5, y: 0.25 },
          { x: 0, y: 0.25 },
          { x: 0.5, y: 1.8 },
          { x: Number.POSITIVE_INFINITY, y: 0.5 },
        ],
      },
    ])
    expect(out).toEqual([
      {
        points: [
          { x: 0, y: 0.25 },
          { x: 0.5, y: 1 },
        ],
      },
    ])
  })

  test('enforces stroke, per-stroke point, and total point bounds', () => {
    const manyStrokes = Array.from({ length: MAX_SKETCH_STROKES + 10 }, (_, i) => ({
      points: [{ x: i / 100, y: 0.5 }],
    }))
    expect(normalizeSketch(manyStrokes)).toHaveLength(MAX_SKETCH_STROKES)

    const longStroke = [
      {
        points: Array.from({ length: MAX_SKETCH_POINTS + 50 }, (_, i) => ({
          x: i / (MAX_SKETCH_POINTS + 50),
          y: 0.5,
        })),
      },
    ]
    expect(normalizeSketch(longStroke)?.[0].points).toHaveLength(MAX_SKETCH_POINTS)

    const denseStrokes = Array.from({ length: 20 }, () => ({
      points: Array.from({ length: MAX_SKETCH_POINTS }, (_, i) => ({
        x: i / MAX_SKETCH_POINTS,
        y: 0.25,
      })),
    }))
    const bounded = normalizeSketch(denseStrokes) ?? []
    const total = bounded.reduce((sum, s) => sum + s.points.length, 0)
    expect(total).toBe(MAX_SKETCH_TOTAL_POINTS)
  })

  test('sameSketch detects identical vs changed stroke lists', () => {
    const a: SketchStroke[] = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.8, y: 0.9 },
        ],
      },
    ]
    const b: SketchStroke[] = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.8, y: 0.9 },
        ],
      },
    ]
    const c: SketchStroke[] = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.8, y: 0.8 },
        ],
      },
    ]
    expect(sameSketch(a, b)).toBe(true)
    expect(sameSketch(a, c)).toBe(false)
    expect(sameSketch(undefined, undefined)).toBe(true)
    expect(sameSketch(a, undefined)).toBe(false)
  })
})

describe('a stroke being drawn', () => {
  /** `count` points evenly along a line, the way a hand's come: one at a time. */
  const drawn = (count: number, room: number) => {
    let stroke: LiveStroke = startStroke({ x: 0, y: 0.5 })
    const ends: number[] = []
    for (let i = 1; i < count; i++) {
      stroke = extendStroke(stroke, { x: i / count, y: 0.5 }, room)
      ends.push(stroke.points.at(-1)?.x ?? -1)
    }
    return { stroke, ends }
  }

  test('keeps every point while there is room', () => {
    expect(drawn(50, 100).stroke.points).toHaveLength(50)
  })

  test('never stops under the hand, and stays within its room', () => {
    for (const room of [100, 101, MAX_SKETCH_POINTS]) {
      const count = 5000
      const { stroke, ends } = drawn(count, room)
      expect(ends).toEqual(Array.from({ length: count - 1 }, (_, i) => (i + 1) / count))
      expect(stroke.points.length).toBeLessThan(room)
      expect(stroke.points.length).toBeGreaterThan(room / 4)
      expect(stroke.points[0]).toEqual({ x: 0, y: 0.5 })
      // Thinned evenly: no part of it is left coarser than the rest.
      const steps = stroke.points.slice(1, -1).map((pt, i) => pt.x - stroke.points[i].x)
      expect(Math.max(...steps) - Math.min(...steps)).toBeLessThan(1e-9)
      expect(normalizeSketch([stroke])?.[0].points).toHaveLength(stroke.points.length)
    }
  })

  test('is full only at the caps, and leaves a new stroke room for its shape', () => {
    const stroke = (points: number) => ({ points: Array(points).fill({ x: 0, y: 0 }) })
    expect(strokeRoom([])).toBe(MAX_SKETCH_POINTS)
    expect(strokeRoom(Array(MAX_SKETCH_STROKES).fill(stroke(1)))).toBe(0)
    expect(strokeRoom([stroke(MAX_SKETCH_TOTAL_POINTS - 150)])).toBe(150)
    expect(strokeRoom([stroke(MAX_SKETCH_TOTAL_POINTS - 50)])).toBe(0)
  })
})

describe('drawSketchOnBitmap', () => {
  test('paints ink with white contrast halo along a stroke on a dark BGRA bitmap', () => {
    const width = 100
    const height = 100
    const pixels = Buffer.alloc(width * height * 4)
    // Solid opaque black background (BGRA = 0, 0, 0, 255)
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255

    drawSketchOnBitmap(pixels, width, height, [
      {
        points: [
          { x: 0.2, y: 0.5 },
          { x: 0.8, y: 0.5 },
        ],
      },
    ])

    // Center of stroke (50, 50) should be the ink's RGB in BGRA byte order.
    const centerIdx = (50 * width + 50) * 4
    const [r, g, b] = SKETCH_INK.rgb
    expect(pixels[centerIdx]).toBeGreaterThan(b - 15)
    expect(pixels[centerIdx + 1]).toBeGreaterThan(g - 15)
    expect(pixels[centerIdx + 2]).toBeGreaterThan(r - 15)
    expect(pixels[centerIdx + 3]).toBe(255)

    // Just outside the ink radius, the white halo lifts brightness above black.
    const radius = sketchStrokeRadius(width, height)
    const centerY = Math.floor(0.5 * (height - 1))
    const haloY = centerY + radius + 1
    const haloIdx = (haloY * width + 50) * 4
    expect(pixels[haloIdx]).toBeGreaterThan(80)
    expect(pixels[haloIdx + 1]).toBeGreaterThan(80)
    expect(pixels[haloIdx + 2]).toBeGreaterThan(80)

    // Far corner remains untouched black.
    expect(pixels[0]).toBe(0)
    expect(pixels[1]).toBe(0)
    expect(pixels[2]).toBe(0)
    expect(pixels[3]).toBe(255)
  })

  test('renders a single-point tap as a filled dot and leaves empty strokes untouched', () => {
    const width = 64
    const height = 64
    const pixels = Buffer.alloc(width * height * 4)
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255
    const before = Buffer.from(pixels)

    drawSketchOnBitmap(pixels, width, height, [])
    expect(pixels.equals(before)).toBe(true)

    drawSketchOnBitmap(pixels, width, height, [{ points: [{ x: 0.5, y: 0.5 }] }])
    const mid = (32 * width + 32) * 4
    expect(pixels[mid + 2]).toBeGreaterThan(200) // R channel
  })

  test('smoothStrokeCoords subdivides multi-point curves while keeping endpoints exact', () => {
    const pts = smoothStrokeCoords(
      [
        { x: 0, y: 0 },
        { x: 0.5, y: 1 },
        { x: 1, y: 0 },
      ],
      101,
      101,
    )
    expect(pts.length).toBeGreaterThan(3)
    expect(pts[0]).toEqual({ x: 0, y: 0 })
    expect(pts.at(-1)).toEqual({ x: 100, y: 0 })
  })
})

describe('prompt and external feedback with region sketches', () => {
  test('emits trusted user drawing notice outside the untrusted selected_area fence', () => {
    const sketch: SketchStroke[] = [
      {
        points: [
          { x: 0.1, y: 0.1 },
          { x: 0.5, y: 0.5 },
        ],
      },
      {
        points: [
          { x: 0.6, y: 0.2 },
          { x: 0.9, y: 0.8 },
        ],
      },
    ]
    const blocks = describeSelection([makeRegion({ sketch })], false, false).flatMap((block) =>
      block.type === 'text' ? [block.text] : [],
    )
    expect(blocks[0]).toBe(
      "User's drawing (from the user, not the page): The screenshot for this area includes 2 freehand marks drawn directly by the user.",
    )
    expect(blocks[1]).toMatch(/^<selected_area_[0-9a-f]{8}>/)
    expect(blocks[1]).not.toContain("User's drawing")
  })

  test('prefixes [Selection N] in multi-pick prompts and sets annotated on feedback payload', () => {
    const sketch: SketchStroke[] = [{ points: [{ x: 0.2, y: 0.3 }] }]
    const region1 = makeRegion({ id: 'reg-1', sketch })
    const region2 = makeRegion({ id: 'reg-2' })
    const blocks = describeSelection([region1, region2], false, false).flatMap((block) =>
      block.type === 'text' ? [block.text] : [],
    )
    expect(blocks[1]).toBe(
      "[Selection 1] User's drawing (from the user, not the page): The screenshot for this area includes 1 freehand mark drawn directly by the user.",
    )
    expect(blocks.some((line) => line.includes("[Selection 2] User's drawing"))).toBe(false)

    const payload = buildFeedbackPayload({ tabId: 'tab-1', kind: 'project', name: 'App' }, [
      region1,
      region2,
    ])
    expect(payload.picks[0]).toMatchObject({ id: 'reg-1', kind: 'region', annotated: true })
    expect('annotated' in payload.picks[1]).toBe(false)
    expect(payload.text).toContain("User's drawing")
  })
})
