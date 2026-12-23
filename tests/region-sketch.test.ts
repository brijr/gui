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
  normalizeSketch,
  SKETCH_PALETTE,
  type SketchStroke,
  sameSketch,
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
    expect(normalizeSketch([{ color: 'red', points: [] }])).toBeUndefined()
    expect(normalizeSketch([{ color: 'red', points: [{ x: Number.NaN, y: 0.5 }] }])).toBeUndefined()
  })

  test('clamps coordinates to [0, 1], falls back invalid colors to red, and dedupes consecutive duplicates', () => {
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
        color: 'red',
        points: [
          { x: 0, y: 0.25 },
          { x: 0.5, y: 1 },
        ],
      },
    ])
  })

  test('enforces stroke, per-stroke point, and total point bounds', () => {
    const manyStrokes = Array.from({ length: MAX_SKETCH_STROKES + 10 }, (_, i) => ({
      color: 'blue' as const,
      points: [{ x: i / 100, y: 0.5 }],
    }))
    expect(normalizeSketch(manyStrokes)).toHaveLength(MAX_SKETCH_STROKES)

    const longStroke = [
      {
        color: 'green' as const,
        points: Array.from({ length: MAX_SKETCH_POINTS + 50 }, (_, i) => ({
          x: i / (MAX_SKETCH_POINTS + 50),
          y: 0.5,
        })),
      },
    ]
    expect(normalizeSketch(longStroke)?.[0].points).toHaveLength(MAX_SKETCH_POINTS)

    const denseStrokes = Array.from({ length: 20 }, () => ({
      color: 'amber' as const,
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
        color: 'red',
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.8, y: 0.9 },
        ],
      },
    ]
    const b: SketchStroke[] = [
      {
        color: 'red',
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.8, y: 0.9 },
        ],
      },
    ]
    const c: SketchStroke[] = [
      {
        color: 'blue',
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.8, y: 0.9 },
        ],
      },
    ]
    expect(sameSketch(a, b)).toBe(true)
    expect(sameSketch(a, c)).toBe(false)
    expect(sameSketch(undefined, undefined)).toBe(true)
    expect(sameSketch(a, undefined)).toBe(false)
  })
})

describe('drawSketchOnBitmap', () => {
  test('paints colored ink with white contrast halo along a stroke on a dark BGRA bitmap', () => {
    const width = 100
    const height = 100
    const pixels = Buffer.alloc(width * height * 4)
    // Solid opaque black background (BGRA = 0, 0, 0, 255)
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255

    drawSketchOnBitmap(pixels, width, height, [
      {
        color: 'red',
        points: [
          { x: 0.2, y: 0.5 },
          { x: 0.8, y: 0.5 },
        ],
      },
    ])

    // Center of stroke (50, 50) should match red palette RGB in BGRA byte order.
    const centerIdx = (50 * width + 50) * 4
    const [r, g, b] = SKETCH_PALETTE.red.rgb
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

    drawSketchOnBitmap(pixels, width, height, [{ color: 'blue', points: [{ x: 0.5, y: 0.5 }] }])
    const mid = (32 * width + 32) * 4
    expect(pixels[mid]).toBeGreaterThan(200) // B channel for blue ink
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
        color: 'red',
        points: [
          { x: 0.1, y: 0.1 },
          { x: 0.5, y: 0.5 },
        ],
      },
      {
        color: 'blue',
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
    const sketch: SketchStroke[] = [{ color: 'amber', points: [{ x: 0.2, y: 0.3 }] }]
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
