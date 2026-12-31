import { describe, expect, test } from 'bun:test'
import {
  actualSize,
  boardArea,
  CLEAR_MIN_WIDTH,
  cameraAt,
  centreIn,
  clearArea,
  dragFrom,
  dragOffset,
  farthestZoom,
  fitAround,
  fitIn,
  inMarquee,
  marqueeRect,
  menuPoint,
  PINCH_DELTA_MAX,
  scrollBy,
  shownShare,
  wheelBy,
  zoomAbout,
  zoomToBox,
} from '../src/renderer/src/board/camera'
import { BOARD_ZOOM_MIN, fitCamera, ZOOM_MAX, ZOOM_MIN } from '../src/shared/board'
import {
  boardFromBoardView,
  boardPoint,
  boardRect,
  boardViewFromBoard,
  boardViewPoint,
  boardViewRect,
  boardViewRectFromBoard,
} from '../src/shared/coords'

// The canvas board's camera, as plain functions: where a pan, a zoom, a fit or a reveal leaves it.

const camera = { x: 100, y: 50, zoom: 0.5 }

describe('the board camera', () => {
  test('a camera can put any board point under any view point', () => {
    const made = cameraAt(boardPoint(500, 400), boardViewPoint(200, 100), 2)
    expect(made).toEqual({ x: 400, y: 350, zoom: 2 })
    expect(boardViewFromBoard(boardPoint(500, 400), made)).toEqual(boardViewPoint(200, 100))
  })

  test('zooming keeps the board point under the pointer where it is, within the zoom range', () => {
    const at = boardViewPoint(320, 180)
    const under = boardFromBoardView(at, camera)
    const zoomed = zoomAbout(camera, 1.25, at)
    expect(zoomed.zoom).toBe(0.625)
    const after = boardFromBoardView(at, zoomed)
    expect(after.x).toBeCloseTo(under.x, 9)
    expect(after.y).toBeCloseTo(under.y, 9)
    expect(zoomAbout(camera, 100, at).zoom).toBe(ZOOM_MAX)
    expect(zoomAbout(camera, 0.001, at).zoom).toBe(ZOOM_MIN)
  })

  test('a wheel scrolls by its delta on screen, more board the further out', () => {
    expect(scrollBy(camera, boardViewPoint(10, -20))).toEqual({ x: 120, y: 10, zoom: 0.5 })
    expect(scrollBy({ ...camera, zoom: 2 }, boardViewPoint(10, -20))).toEqual({
      x: 105,
      y: 40,
      zoom: 2,
    })
  })

  test('a drag pans so the board follows the pointer, and says how far it went on the board', () => {
    const start = boardViewPoint(100, 100)
    const at = boardViewPoint(160, 70)
    const panned = dragFrom(camera, start, at)
    expect(panned).toEqual({ x: -20, y: 110, zoom: 0.5 })
    expect(boardFromBoardView(at, panned)).toEqual(boardFromBoardView(start, camera))
    expect(dragOffset(start, at, camera)).toEqual({ dx: 120, dy: -60 })
  })

  test('fitting within part of the view is fitting the whole, moved to that part', () => {
    const bounds = boardRect(0, 0, 3000, 900)
    const whole = fitIn(bounds, boardViewRect(0, 0, 1200, 800))
    expect(whole).toEqual(fitCamera(bounds, { width: 1200, height: 800 }))
    const right = fitIn(bounds, boardViewRect(400, 0, 800, 800))
    const alone = fitCamera(bounds, { width: 800, height: 800 })
    expect(right.zoom).toBe(alone.zoom)
    // What the narrower view shows at its left edge shows at the area's left edge instead.
    expect(boardViewFromBoard(boardPoint(alone.x, alone.y), right)).toEqual(boardViewPoint(400, 0))
    // An empty board: the usual starting camera, in the area.
    expect(fitIn(null, boardViewRect(0, 0, 1200, 800))).toEqual({ x: -64, y: -64, zoom: 0.5 })
  })

  test('zooming to the selection fills the area with it, closer than 100% when it is small', () => {
    const area = boardViewRect(0, 0, 1200, 800)
    const small = boardRect(500, 500, 200, 100)
    // Fitting everything stops at 100%; the selection goes on to the board's closest zoom.
    expect(fitIn(small, area).zoom).toBe(1)
    const close = fitIn(small, area, true)
    expect(close.zoom).toBe(ZOOM_MAX)
    expect(boardViewFromBoard(boardPoint(600, 550), close)).toEqual(boardViewPoint(600, 400))
    // A big one shrinks to fit either way, and never past any board's farthest zoom.
    const big = boardRect(0, 0, 3000, 900)
    expect(fitIn(big, area, true)).toEqual(fitIn(big, area))
    expect(fitIn(boardRect(0, 0, 1e7, 1e7), area, true).zoom).toBe(BOARD_ZOOM_MIN)
  })

  test('zooming out stops at 5%, or where a larger board is all in sight', () => {
    const size = { width: 1200, height: 800 }
    const all = boardViewRect(0, 0, size.width, size.height)
    const at = boardViewPoint(600, 400)
    const row = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `f${i}`,
        name: `F${i}`,
        ...{ x: i * 1520, y: 0, width: 1440, height: 900 },
      }))
    expect(farthestZoom(boardArea(row(4), []), size)).toBe(ZOOM_MIN)
    expect(farthestZoom(null, size)).toBe(ZOOM_MIN)
    const area = boardArea(row(40), [])
    const min = farthestZoom(area, size)
    expect(min).toBe(fitIn(area, all).zoom)
    expect(min).toBeLessThan(ZOOM_MIN)
    // By the wheel and by steps; and what's fitted shows whole.
    expect(zoomAbout(camera, 0.001, at, min).zoom).toBe(min)
    const out = { deltaX: 0, deltaY: 100, ctrlKey: false, metaKey: true }
    expect(wheelBy({ ...camera, zoom: min }, out, at, min).zoom).toBe(min)
    const shown = boardViewRectFromBoard(boardRect(0, 0, 40 * 1520 - 80, 900), fitIn(area, all))
    expect(shown.x).toBeGreaterThanOrEqual(0)
    expect(shown.x + shown.width).toBeLessThanOrEqual(size.width)
    // Out past it already (frames went): it stays there, and comes in from there.
    expect(zoomAbout({ ...camera, zoom: 0.02 }, 0.5, at).zoom).toBe(0.02)
    expect(zoomAbout({ ...camera, zoom: 0.02 }, 1.25, at).zoom).toBeCloseTo(0.025)
  })

  test('100% keeps the board point under the middle where it is', () => {
    const at = boardViewPoint(600, 400)
    const actual = actualSize(camera, at)
    expect(actual.zoom).toBe(1)
    expect(boardFromBoardView(at, actual)).toEqual(boardFromBoardView(at, camera))
    expect(actualSize(actual, at)).toEqual(actual)
  })

  test('a frame revealed is centred in the area, at the zoom there is', () => {
    const area = boardViewRect(400, 0, 800, 800)
    const centred = centreIn(boardRect(1000, 1000, 1440, 900), area, 0.5)
    expect(centred.zoom).toBe(0.5)
    expect(boardViewFromBoard(boardPoint(1720, 1450), centred)).toEqual(boardViewPoint(800, 400))
  })

  test('how much of a rect shows in an area', () => {
    const area = boardViewRect(0, 0, 100, 100)
    expect(shownShare(boardViewRect(10, 10, 20, 20), area)).toBe(1)
    expect(shownShare(boardViewRect(90, 0, 20, 100), area)).toBe(0.5)
    expect(shownShare(boardViewRect(200, 0, 20, 20), area)).toBe(0)
    // Larger than the area and filling it: all there is room to show.
    expect(shownShare(boardViewRect(-50, -50, 200, 200), area)).toBe(1)
  })

  test('a marquee is the same box dragged either way, and catches what it touches', () => {
    expect(marqueeRect(boardViewPoint(50, 80), boardViewPoint(10, 20))).toEqual(
      boardViewRect(10, 20, 40, 60),
    )
    const marquee = boardViewRect(0, 0, 100, 100)
    // At (100, 50) and 0.5, board (300, 250) is drawn at view (100, 100).
    expect(inMarquee(boardRect(298, 248, 10, 10), marquee, camera)).toBe(true)
    expect(inMarquee(boardRect(300, 250, 10, 10), marquee, camera)).toBe(false)
  })
})

describe('the Zoom tool', () => {
  const size = { width: 800, height: 600 }
  test('a box fills the view, centred, by its tighter side', () => {
    // At 50%, a 200 × 200 box on screen into 800 × 600: 3× more, by its height (4× would crop it).
    const box = boardViewRect(300, 250, 200, 200)
    const made = zoomToBox(camera, box, size)
    expect(made.zoom).toBeCloseTo(1.5)
    const centre = boardFromBoardView(boardViewPoint(400, 300), made)
    expect(centre).toEqual(boardFromBoardView(boardViewPoint(400, 350), camera))
  })

  test('within the board’s zoom range, and a box with no width fits by its height', () => {
    expect(zoomToBox(camera, boardViewRect(10, 10, 4, 4), size).zoom).toBe(ZOOM_MAX)
    expect(zoomToBox(camera, boardViewRect(10, 10, 0, 300), size).zoom).toBeCloseTo(1)
    const far = { ...camera, zoom: ZOOM_MIN }
    expect(zoomToBox(far, boardViewRect(-4000, -4000, 9000, 9000), size).zoom).toBe(ZOOM_MIN)
  })
})

describe('the wheel', () => {
  const wheel = (
    deltaX: number,
    deltaY: number,
    keys: { ctrlKey?: boolean; metaKey?: boolean },
  ) => ({
    deltaX,
    deltaY,
    ctrlKey: false,
    metaKey: false,
    ...keys,
  })
  const at = boardViewPoint(200, 100)

  test('scrolling pans, at the zoom there is', () => {
    expect(wheelBy(camera, wheel(10, -20, {}), at)).toEqual(
      scrollBy(camera, boardViewPoint(10, -20)),
    )
  })

  test('⌘-scroll zooms about the pointer', () => {
    const zoomed = wheelBy(camera, wheel(0, -100, { metaKey: true }), at)
    expect(zoomed.zoom).toBeCloseTo(camera.zoom * Math.exp(0.2))
    expect(boardFromBoardView(at, zoomed).x).toBeCloseTo(boardFromBoardView(at, camera).x)
  })

  test('a pinch (⌃-scroll) zooms faster, and a mouse notch with ⌃ is one step at most', () => {
    const pinch = wheelBy(camera, wheel(0, -10, { ctrlKey: true }), at)
    expect(pinch.zoom).toBeCloseTo(camera.zoom * Math.exp(0.1))
    const notch = wheelBy(camera, wheel(0, -100, { ctrlKey: true }), at)
    expect(notch.zoom).toBeCloseTo(camera.zoom * Math.exp(PINCH_DELTA_MAX * 0.01))
  })
})

describe('the area the floating chat leaves clear', () => {
  const size = { width: 1200, height: 800 }
  const all = boardViewRect(0, 0, 1200, 800)

  test('all of the board when there is no chat, or it covers little of its height', () => {
    expect(clearArea(size, null)).toEqual(all)
    expect(clearArea(size, boardViewRect(800, 700, 400, 100))).toEqual(all)
  })

  test('all of it when the chat is off the board, or leaves no side wide enough', () => {
    expect(clearArea(size, boardViewRect(1300, 0, 300, 800))).toEqual(all)
    const middle = boardViewRect(CLEAR_MIN_WIDTH - 10, 0, 1200 - 2 * (CLEAR_MIN_WIDTH - 10), 800)
    expect(clearArea(size, middle)).toEqual(all)
  })

  test('the wider side of the chat otherwise', () => {
    expect(clearArea(size, boardViewRect(800, 100, 400, 600))).toEqual(
      boardViewRect(0, 0, 800, 800),
    )
    expect(clearArea(size, boardViewRect(0, 0, 400, 800))).toEqual(boardViewRect(400, 0, 800, 800))
  })
})

describe('fitting around the floating chat', () => {
  const size = { width: 1200, height: 800 }
  const plainFit = (bounds: ReturnType<typeof boardRect>) =>
    fitIn(bounds, boardViewRect(0, 0, size.width, size.height))
  const under = (
    bounds: ReturnType<typeof boardRect>,
    camera: { x: number; y: number; zoom: number },
    chat: ReturnType<typeof boardViewRect>,
  ) => {
    const drawn = boardViewRectFromBoard(bounds, camera)
    return (
      drawn.x < chat.x + chat.width &&
      chat.x < drawn.x + drawn.width &&
      drawn.y < chat.y + chat.height &&
      chat.y < drawn.y + drawn.height
    )
  }

  test('the plain fit when there is no chat, or the plain fit already misses it', () => {
    const bounds = boardRect(0, 0, 1000, 1000)
    const plain = plainFit(bounds)
    expect(fitAround(bounds, size, null)).toEqual(plain)
    const corner = boardViewRect(960, 700, 220, 90)
    expect(under(bounds, plain, corner)).toBe(false)
    expect(fitAround(bounds, size, corner)).toEqual(plain)
  })

  test('beside the chat when the plain fit leaves some under it, as large as that allows', () => {
    // A short chat in the bottom corner, an eighth of the height: the plain fit reaches under it.
    const bounds = boardRect(0, 0, 2000, 1300)
    const chat = boardViewRect(820, 690, 360, 90)
    const plain = plainFit(bounds)
    expect(under(bounds, plain, chat)).toBe(true)
    const camera = fitAround(bounds, size, chat)
    expect(under(bounds, camera, chat)).toBe(false)
    // Above it shows larger than left of it, and it stays centred across.
    expect(camera.zoom).toBe(fitIn(bounds, boardViewRect(0, 0, 1200, 690)).zoom)
    expect(camera.zoom).toBeGreaterThan(fitIn(bounds, boardViewRect(0, 0, 820, 800)).zoom)
    expect(camera.zoom).toBeLessThan(plain.zoom)
    const drawn = boardViewRectFromBoard(bounds, camera)
    expect(drawn.x + drawn.width / 2).toBeCloseTo(600)
    expect(drawn.y + drawn.height).toBeCloseTo(690 - 64)
  })

  test('moved from the plain fit only as far as clears the chat', () => {
    // Beside a tall chat, as large as the plain fit when the height is what holds it, and
    // moved left only until it keeps the fit's margin from the chat: not centred left of it.
    const square = boardRect(0, 0, 1000, 1000)
    const tall = boardViewRect(900, 0, 300, 800)
    const beside = fitAround(square, size, tall)
    expect(under(square, beside, tall)).toBe(false)
    expect(beside.zoom).toBe(plainFit(square).zoom)
    const drawn = boardViewRectFromBoard(square, beside)
    expect(drawn.x + drawn.width).toBeCloseTo(900 - 64)
    expect(drawn.y + drawn.height / 2).toBeCloseTo(400)
  })

  test('of two sides it shows as large in, the one it moves less to', () => {
    const bounds = boardRect(0, 0, 300, 1000)
    const chat = boardViewRect(450, 0, 200, 800)
    const camera = fitAround(bounds, size, chat)
    expect(camera.zoom).toBe(plainFit(bounds).zoom)
    // Right of the chat, at the fit's margin from it.
    expect(boardViewRectFromBoard(bounds, camera).x).toBeCloseTo(650 + 64)
  })

  test('the plain fit when the chat leaves no side with room, and closer up for a selection', () => {
    const bounds = boardRect(0, 0, 1000, 1000)
    expect(fitAround(bounds, size, boardViewRect(100, 100, 1000, 600))).toEqual(plainFit(bounds))
    const small = boardRect(0, 0, 100, 100)
    const chat = boardViewRect(500, 0, 700, 800)
    const camera = fitAround(small, size, chat, true)
    expect(camera.zoom).toBe(ZOOM_MAX)
    const drawn = boardViewRectFromBoard(small, camera)
    expect(drawn.x + drawn.width).toBeCloseTo(500 - 64)
    expect(drawn.y + drawn.height / 2).toBeCloseTo(400)
  })
})

describe('a menu opened from the keyboard', () => {
  const box = { left: 100, top: 50, width: 800, height: 600 }
  test("opens at the area's corner, kept on the board, in the window's pixels", () => {
    const area = { x: 200, y: 100, width: 100, height: 100 }
    const shown = boardViewRectFromBoard(boardRect(200, 100, 100, 100), camera)
    expect(menuPoint(area, camera, box)).toEqual({ x: 100 + shown.x, y: 50 + shown.y })
    expect(menuPoint({ ...area, x: -5000, y: 9000 }, camera, box)).toEqual({ x: 100, y: 650 })
  })
})
