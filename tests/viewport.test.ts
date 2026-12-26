import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { Inspector } from '../src/main/inspector'
import {
  actualSizePreviewCamera,
  fitPreviewCamera,
  panPreviewCamera,
  placePreview,
  resolvePreviewCamera,
  turnPreviewCamera,
  ViewportEmulation,
  zoomPreviewCamera,
} from '../src/main/viewport'
import { PINCH_DELTA_MAX, wheelZoomFactor, ZOOM_MAX, ZOOM_MIN } from '../src/shared/camera'
import { FRAME_LABEL_HEIGHT, FRAME_MARGIN } from '../src/shared/layout'
import { TOUCH_DEVICES } from '../src/shared/touch-devices'
import {
  customViewportOf,
  frameLabel,
  frameViewport,
  isCustomViewport,
  isViewport,
  MAX_PRESET_NAME,
  MAX_VIEWPORT_PRESETS,
  rotate,
  upright,
  type Viewport,
  type ViewportPreset,
  viewportPreset,
  viewportSpec,
  withViewportPreset,
} from '../src/shared/types'

describe('a preview size the user adds', () => {
  test('is whole and in range on both sides', () => {
    expect(customViewportOf(1280, 720)).toBe('1280x720')
    expect(customViewportOf(100, 4000)).toBe('100x4000')
    expect(customViewportOf(99, 720)).toBeNull()
    expect(customViewportOf(1280, 4001)).toBeNull()
    expect(customViewportOf(1280.5, 720)).toBeNull()
    expect(customViewportOf('1280', 720)).toBeNull()
    expect(customViewportOf(Number.NaN, 720)).toBeNull()
  })

  test('keeps its name trimmed and short; a bad size or name is none', () => {
    expect(viewportPreset('  Pixel 8 ', 412, 915)).toEqual({ name: 'Pixel 8', viewport: '412x915' })
    expect(viewportPreset('', 412, 915)).toEqual({ name: '', viewport: '412x915' })
    expect(viewportPreset('x'.repeat(100), 412, 915)?.name).toHaveLength(MAX_PRESET_NAME)
    expect(viewportPreset('Tiny', 50, 50)).toBeNull()
    expect(viewportPreset(7, 412, 915)).toBeNull()
  })

  test('goes last in the menu; one of the same size takes the new name in its place', () => {
    const phone: ViewportPreset = { name: 'Phone', viewport: '360x640' }
    const wide: ViewportPreset = { name: 'Wide', viewport: '1920x1080' }
    expect(withViewportPreset([phone], wide)).toEqual([phone, wide])
    expect(withViewportPreset([phone, wide], { name: 'Small', viewport: '360x640' })).toEqual([
      { name: 'Small', viewport: '360x640' },
      wide,
    ])
    const many = Array.from(
      { length: MAX_VIEWPORT_PRESETS },
      (_, i): ViewportPreset => ({ name: '', viewport: `${1000 + i}x700` }),
    )
    const kept = withViewportPreset(many, phone)
    expect(kept).toHaveLength(MAX_VIEWPORT_PRESETS)
    expect(kept.at(-1)).toEqual(phone)
    expect(kept).not.toContain(many[0])
  })

  test('is named as the user named it, else by its size', () => {
    const presets: ViewportPreset[] = [
      { name: 'Pixel 8', viewport: '412x915' },
      { name: '', viewport: '1280x720' },
    ]
    expect(viewportSpec('412x915', presets)).toMatchObject({ name: 'Pixel 8', mobile: false })
    expect(frameLabel('412x915', 1, presets)).toEqual({ name: 'Pixel 8', detail: ' · 412 × 915' })
    expect(viewportSpec('1280x720', presets).name).toBe('1280 × 720')
    expect(frameLabel('1280x720', 0.5, presets)).toEqual({ name: '1280 × 720', detail: ' · 50%' })
    expect(viewportSpec('412x915').name).toBe('412 × 915')
  })
})

describe('a size on its side', () => {
  test('phones, tablets and sizes of the user’s own turn and come back; the rest has no other way up', () => {
    for (const id of ['mobile', 'tablet', 'pixel-10', '1280x720'] as const) {
      const turned = rotate(id)
      if (!turned) throw new Error(`${id} doesn't turn`)
      const { size, mobile } = viewportSpec(id)
      expect(viewportSpec(turned)).toMatchObject({
        size: { width: size?.height, height: size?.width },
        mobile,
      })
      expect(upright(turned)).toBe(id)
      expect(rotate(turned)).toBe(id)
    }
    for (const id of ['desktop', 'laptop', '1080x1080'] as const) expect(rotate(id)).toBeNull()
  })

  test('is labelled with the size it is now', () => {
    const presets: ViewportPreset[] = [{ name: 'Banner', viewport: '1200x628' }]
    expect(frameLabel('mobile-rotated', 1)).toEqual({ name: 'Mobile', detail: ' · 844 × 390' })
    expect(frameLabel('1200x628-rotated', 1, presets)).toEqual({
      name: 'Banner',
      detail: ' · 628 × 1200',
    })
    expect(frameLabel('1200x628-rotated', 1)).toEqual({ name: '628 × 1200', detail: '' })
  })

  test('zoomed in, turning keeps the same part of the page in the middle, there and back', () => {
    const canvas = area(1000, 700)
    const middle = (viewport: Viewport, camera: { x: number; y: number; zoom: number }) => {
      const { size } = viewportSpec(viewport)
      return {
        x: (camera.x + canvas.width / 2 / camera.zoom) / (size?.width ?? 0),
        y: (camera.y + canvas.height / 2 / camera.zoom) / (size?.height ?? 0),
      }
    }
    const camera = { x: 20, y: 310, zoom: 1.6 }
    const turned = turnPreviewCamera('mobile', 'mobile-rotated', canvas, camera)
    expect(turned.zoom).toBe(1.6)
    expect(middle('mobile-rotated', turned).x).toBeCloseTo(middle('mobile', camera).x)
    expect(middle('mobile-rotated', turned).y).toBeCloseTo(middle('mobile', camera).y)
    const back = turnPreviewCamera('mobile-rotated', 'mobile', canvas, turned)
    expect(back.x).toBeCloseTo(camera.x)
    expect(back.y).toBeCloseTo(camera.y)
  })
})

describe('the listed devices', () => {
  test('are touch screens held upright, phones first, each at a size and name of its own', () => {
    const kinds = TOUCH_DEVICES.map(({ kind }) => kind)
    expect(kinds).toEqual([...kinds].sort())
    const sizes = TOUCH_DEVICES.map(({ size }) => `${size.width}x${size.height}`)
    expect(new Set(sizes).size).toBe(sizes.length)
    expect(new Set(TOUCH_DEVICES.map(({ name }) => name)).size).toBe(sizes.length)
    for (const { id, name, size } of TOUCH_DEVICES) {
      expect(size.width).toBeLessThan(size.height)
      expect(isViewport(id)).toBe(true)
      expect(viewportSpec(id)).toMatchObject({ name, size, mobile: true })
      expect(frameLabel(id, 1)).toEqual({ name, detail: ` · ${size.width} × ${size.height}` })
    }
  })

  test('are known by name: a size or a frame with the same numbers is no touch screen', () => {
    for (const { size } of TOUCH_DEVICES) {
      const preset = viewportPreset('My phone', size.width, size.height)
      if (!preset) throw new Error('No preset')
      expect(viewportSpec(preset.viewport, [preset])).toMatchObject({
        name: 'My phone',
        mobile: false,
      })
      const frame = frameViewport(size)
      expect(isCustomViewport(frame)).toBe(true)
      expect(viewportSpec(frame).mobile).toBe(false)
    }
  })
})

const area = (width: number, height: number) => ({ x: 0, y: 0, width, height })
/** The room a device frame has in `area`, less its margin and label. */
const room = (width: number, height: number) => ({
  width: width - FRAME_MARGIN * 2,
  height: height - FRAME_MARGIN * 2 - FRAME_LABEL_HEIGHT,
})

describe('a canvas frame at its own size', () => {
  test('device sizes and widths open as that device; any other size as its own', () => {
    expect(frameViewport({ width: 390, height: 844 })).toBe('mobile')
    expect(frameViewport({ width: 1440, height: 900 })).toBe('laptop')
    // A long page at a device's width scrolls in that device, as before.
    expect(frameViewport({ width: 390, height: 2400 })).toBe('mobile')
    expect(frameViewport({ width: 1080, height: 1080 })).toBe('1080x1080')
    expect(frameViewport({ width: 300, height: 250 })).toBe('300x250')
    // A story is a poster; a longer page at another width opens laptop-high and scrolls.
    expect(frameViewport({ width: 1080, height: 1920 })).toBe('1080x1920')
    expect(frameViewport({ width: 1280, height: 4000 })).toBe('1280x900')
    expect(isCustomViewport('1200x630')).toBe(true)
    expect(isCustomViewport('mobile')).toBe(false)
    expect(isCustomViewport('12x')).toBe(false)
  })

  test('its spec and label name the size', () => {
    expect(viewportSpec('1080x1080')).toEqual({
      id: '1080x1080',
      name: '1080 × 1080',
      size: { width: 1080, height: 1080 },
      mobile: false,
    })
    expect(frameLabel('1080x1080', 1)).toEqual({ name: '1080 × 1080', detail: '' })
    expect(frameLabel('1080x1080', 0.5)).toEqual({ name: '1080 × 1080', detail: ' · 50%' })
    // Devices are labelled as before.
    expect(frameLabel('laptop', 1)).toEqual({ name: 'Laptop', detail: ' · 1440 × 900' })
  })

  test('lays out at exactly its size, drawn smaller to fit and never larger', () => {
    // Fits: drawn at 100%, centered under its label.
    const small = placePreview('300x250', area(1200, 800))
    expect(small.emulation).toEqual({ width: 300, height: 250, scale: 1, mobile: false })
    expect(small.bounds).toEqual({
      x: 450,
      y: Math.round(FRAME_LABEL_HEIGHT + (800 - FRAME_LABEL_HEIGHT - 250) / 2),
      width: 300,
      height: 250,
    })
    // Too large for the window: the page keeps its CSS size, drawn at the scale that fits.
    const square = placePreview('1080x1080', area(1200, 800))
    const fit = Math.floor((room(1200, 800).height / 1080) * 1000) / 1000
    expect(square.emulation).toEqual({ width: 1080, height: 1080, scale: fit, mobile: false })
    expect(square.bounds.width).toBe(Math.round(1080 * fit))
    expect(square.bounds.height).toBe(Math.round(1080 * fit))
    // A wide one is held by the width.
    const og = placePreview('1200x630', area(1000, 900))
    expect(og.emulation?.scale).toBe(Math.floor((room(1000, 900).width / 1200) * 1000) / 1000)
    expect(og.emulation).toMatchObject({ width: 1200, height: 630 })
  })

  test('its camera fits it under its label, and zooms and pans like the board', () => {
    const window = area(1200, 800)
    const fit = fitPreviewCamera('laptop', window)
    // 1440 x 900 fits at 80%: 1152 x 720, centered under its label.
    expect(fit.zoom).toBe(0.8)
    const placed = placePreview('laptop', window)
    expect(placed.fit).toBe(true)
    expect(placed.bounds).toEqual({ x: 24, y: 52, width: 1152, height: 720 })
    expect(placed.emulation).toEqual({ width: 1440, height: 900, scale: 0.8, mobile: false })
    expect(placed.clipped).toBe(false)
    expect(placed.visible).toEqual(placed.bounds)

    // Zoomed in past fit: drawn larger than the canvas, clipped to it, laid out at its CSS size.
    const zoomed = placePreview('laptop', window, { x: 120, y: 50, zoom: 1.5 })
    expect(zoomed.clipped).toBe(true)
    expect(zoomed.fit).toBe(false)
    expect(zoomed.zoomed).toBe(true)
    expect(zoomed.emulation).toEqual({ width: 1440, height: 900, scale: 1.5, mobile: false })
    expect(zoomed.bounds).toEqual({ x: -180, y: -75, width: 2160, height: 1350 })
    expect(zoomed.visible).toEqual(window)

    // A frame drawn smaller than the canvas can be panned aside, keeping a quarter of it in
    // sight (96px at least): the whole of a smaller page stays inside the canvas.
    const small = placePreview('laptop', window, { x: 0, y: 0, zoom: 0.4 })
    expect(small.clipped).toBe(false)
    expect(small.emulation?.scale).toBe(0.4)
    // 576 x 360: dragged right until only a quarter (144px) of it shows, or left to its far edge.
    expect(panPreviewCamera('laptop', window, { x: 0, y: 0, zoom: 0.4 }, 5000, 0)).toEqual({
      x: (144 - 1200) / 0.4,
      y: 0,
      zoom: 0.4,
    })
    expect(panPreviewCamera('laptop', window, { x: 0, y: 0, zoom: 0.4 }, -5000, 0)).toEqual({
      x: (1440 * 0.4 - 144) / 0.4,
      y: 0,
      zoom: 0.4,
    })
    // At fit, a drag moves the page off center instead of being ignored.
    const atFit = panPreviewCamera('laptop', window, fit, 60, 0)
    expect(atFit.x).toBeCloseTo(fit.x - 60 / fit.zoom, 9)
    expect(atFit.y).toBe(fit.y)
    expect(resolvePreviewCamera('laptop', window, atFit).fit).toBe(false)
  })

  test('Actual Size is 100% centered, Desktop at 100% fits the canvas', () => {
    const window = area(1200, 800)
    expect(actualSizePreviewCamera('desktop', window)).toEqual({ x: 0, y: 0, zoom: 1 })
    expect(placePreview('desktop', window).emulation).toBeNull()
    const actual = actualSizePreviewCamera('laptop', window)
    expect(actual).toEqual({ x: 120, y: 50, zoom: 1 })
    const placed = placePreview('laptop', window, actual)
    expect(placed.clipped).toBe(true)
    expect(placed.bounds).toEqual({ x: -120, y: -50, width: 1440, height: 900 })
  })

  test('a stored camera that fits again is dropped, so the view follows the canvas', () => {
    const window = area(1200, 800)
    expect(resolvePreviewCamera('desktop', window, { x: 0, y: 0, zoom: 1 }).fit).toBe(true)
    const fit = fitPreviewCamera('laptop', window)
    expect(resolvePreviewCamera('laptop', window, fit).fit).toBe(true)
    expect(resolvePreviewCamera('laptop', window, { ...fit, zoom: fit.zoom * 1.5 }).fit).toBe(false)
    // A panned camera is kept in reach of the canvas: the page can be dragged until only a
    // quarter of it (at 1.5x: 540px of 2160, 337.5px of 1350) is still in sight.
    expect(resolvePreviewCamera('laptop', window, { x: 5000, y: 5000, zoom: 1.5 }).camera).toEqual({
      x: 1440 - 540 / 1.5,
      y: 900 - 337.5 / 1.5,
      zoom: 1.5,
    })
  })

  test('zooming keeps the page point under the pointer where it is, within range', () => {
    const window = area(1000, 700)
    const camera = { x: 100, y: 50, zoom: 1.2 }
    const at = { x: 300, y: 200 }
    const under = { x: camera.x + at.x / camera.zoom, y: camera.y + at.y / camera.zoom }
    const zoomed = zoomPreviewCamera('laptop', window, camera, 1.25, at)
    expect(zoomed.zoom).toBeCloseTo(1.5, 9)
    expect(zoomed.x + at.x / zoomed.zoom).toBeCloseTo(under.x, 9)
    expect(zoomed.y + at.y / zoomed.zoom).toBeCloseTo(under.y, 9)
    expect(zoomPreviewCamera('laptop', window, camera, 100, at).zoom).toBe(ZOOM_MAX)
    expect(zoomPreviewCamera('laptop', window, camera, 0.001, at).zoom).toBe(ZOOM_MIN)
  })

  test('a middle-button drag pans the page with the pointer, as far as keeps a quarter in sight', () => {
    const window = area(1000, 700)
    const camera = { x: 300, y: 200, zoom: 1.5 }
    expect(panPreviewCamera('laptop', window, camera, 60, -30)).toEqual({
      x: 260,
      y: 220,
      zoom: 1.5,
    })
    // At 1.5x the page is 2160 x 1350: kept until 540 x 337.5 of it still shows.
    expect(panPreviewCamera('laptop', window, camera, 5000, 5000)).toEqual({
      x: (540 - 1000) / 1.5,
      y: (337.5 - 700) / 1.5,
      zoom: 1.5,
    })
    expect(panPreviewCamera('laptop', window, camera, -5000, -5000)).toEqual({
      x: 1440 - 540 / 1.5,
      y: 900 - 337.5 / 1.5,
      zoom: 1.5,
    })
  })

  test('zooming a centered device frame around a page point anchors in area coordinates', () => {
    const window = { x: 40, y: 80, width: 1200, height: 800 }
    const placed = placePreview('mobile', window, null)
    // Mobile is centered inside `window`, so `visible` is inset from `area`.
    expect(placed.visible.x).toBeGreaterThan(window.x)
    const css = { x: 120, y: 260 }
    const inArea = {
      x: css.x * placed.scale + (placed.bounds.x - window.x),
      y: css.y * placed.scale + (placed.bounds.y - window.y),
    }
    const zoomed = zoomPreviewCamera('mobile', window, placed.camera, 1.5, inArea)
    const after = placePreview('mobile', window, zoomed)
    // The page point under the pointer stays at the same window pixel after zooming.
    expect(after.bounds.x + css.x * after.scale).toBeCloseTo(
      placed.bounds.x + css.x * placed.scale,
      0,
    )
    expect(after.bounds.y + css.y * after.scale).toBeCloseTo(
      placed.bounds.y + css.y * placed.scale,
      0,
    )
  })

  test('a wheel zooms by its notch or pinch, and Desktop zoomed in lays out at the canvas size', () => {
    expect(wheelZoomFactor(100, false, false)).toBe(1)
    expect(wheelZoomFactor(100, true, false)).toBeCloseTo(Math.exp(-PINCH_DELTA_MAX * 0.01), 9)
    expect(wheelZoomFactor(-100, true, false)).toBeCloseTo(Math.exp(PINCH_DELTA_MAX * 0.01), 9)
    expect(wheelZoomFactor(5, true, false)).toBeCloseTo(Math.exp(-5 * 0.01), 9)
    expect(wheelZoomFactor(100, false, true)).toBeCloseTo(Math.exp(-100 * 0.002), 9)
    // Desktop zoomed in keeps its layout width (the canvas's), magnified and clipped.
    const window = area(1000, 700)
    const placed = placePreview('desktop', window, { x: 100, y: 50, zoom: 1.5 })
    expect(placed.emulation).toEqual({ width: 1000, height: 700, scale: 1.5, mobile: false })
    expect(placed.bounds).toEqual({ x: -150, y: -75, width: 1500, height: 1050 })
    expect(placed.visible).toEqual(window)
    // The frame label names the percent once zoomed in past fit, or at 100% when zoomed.
    expect(frameLabel('laptop', 1.5, [], true)).toEqual({
      name: 'Laptop',
      detail: ' · 1440 × 900 · 150%',
    })
    expect(frameLabel('laptop', 1, [], true)).toEqual({
      name: 'Laptop',
      detail: ' · 1440 × 900 · 100%',
    })
    expect(frameLabel('laptop', 1, [], false)).toEqual({ name: 'Laptop', detail: ' · 1440 × 900' })
  })
})

/** A stand-in inspector: its lock runs one section at a time; commands are recorded. */
function standInInspector() {
  const sent: { method: string; params?: Record<string, unknown> }[] = []
  let tail: Promise<unknown> = Promise.resolve()
  const inspector = Object.assign(new EventEmitter(), {
    exclusive: <T>(fn: () => Promise<T>) => {
      const run = tail.then(fn)
      tail = run.catch(() => undefined)
      return run
    },
    command: async (method: string, params?: Record<string, unknown>) => {
      sent.push({ method, params })
      return {}
    },
  })
  const idle = () => new Promise((resolve) => setTimeout(resolve, 0))
  return { inspector: inspector as unknown as Inspector, emitter: inspector, sent, idle }
}

describe("the preview's emulated viewport", () => {
  test('sends the frame again after a capture may have left the page at its own scale', async () => {
    const { inspector, emitter, sent, idle } = standInInspector()
    const emulation = new ViewportEmulation(inspector)
    const laptop = placePreview('laptop', area(1200, 800)).emulation
    emulation.set(laptop)
    await idle()
    const overrides = () => sent.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride')
    expect(overrides()).toHaveLength(1)
    // Unchanged, nothing is sent.
    emulation.set(laptop)
    await idle()
    expect(overrides()).toHaveLength(1)
    // A capture cut short by a reload left Chromium drawing the page at its clip's scale: the
    // laptop frame goes back, though it's what was last sent.
    emitter.emit('emulationLost')
    await idle()
    expect(overrides()).toHaveLength(2)
    expect(overrides()[1]?.params).toMatchObject({
      width: 1440,
      height: 900,
      scale: laptop?.scale,
      dontSetVisibleSize: true,
    })
    emulation.dispose()
  })

  test('a phone says which way up it is; a laptop and a zoomed Desktop say nothing', async () => {
    const sent: Record<string, unknown>[] = []
    const emulation = new ViewportEmulation(
      Object.assign(new EventEmitter(), {
        exclusive: (fn: () => Promise<unknown>) => fn(),
        command: async (method: string, params: Record<string, unknown>) => {
          if (method === 'Emulation.setDeviceMetricsOverride') sent.push(params)
        },
      }) as unknown as Inspector,
    )
    const canvas = area(1600, 1000)
    const show = async (
      viewport: Viewport,
      camera: { x: number; y: number; zoom: number } | null = null,
    ) => {
      await emulation.apply(placePreview(viewport, canvas, camera).emulation)
      return sent.at(-1)
    }
    expect(await show('mobile')).toMatchObject({
      width: 390,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    })
    expect(await show('mobile-rotated')).toMatchObject({
      width: 844,
      height: 390,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    })
    expect(await show('laptop')).not.toHaveProperty('screenOrientation')
    expect(await show('1280x720-rotated')).not.toHaveProperty('screenOrientation')
    expect(await show('desktop', { x: 0, y: 0, zoom: 2 })).not.toHaveProperty('screenOrientation')
  })

  test('apply resolves once the page has the emulation, the newest winning', async () => {
    const { inspector, sent, idle } = standInInspector()
    const emulation = new ViewportEmulation(inspector)
    const laptop = placePreview('laptop', area(1200, 800)).emulation
    const mobile = placePreview('mobile', area(1200, 800)).emulation
    if (!laptop || !mobile) throw new Error('No emulation')
    const first = emulation.apply(laptop)
    const second = emulation.apply(mobile)
    await Promise.all([first, second])
    await idle()
    const overrides = sent.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride')
    expect(overrides.at(-1)?.params).toMatchObject({ width: 390, height: 844 })
    expect(emulation.scale).toBe(mobile.scale)
    emulation.dispose()
  })

  test('apply resolves once without retrying forever when CDP fails', async () => {
    let calls = 0
    let tail: Promise<unknown> = Promise.resolve()
    const failing = Object.assign(new EventEmitter(), {
      exclusive: <T>(fn: () => Promise<T>) => {
        const run = tail.then(fn)
        tail = run.catch(() => undefined)
        return run
      },
      command: async () => {
        calls++
        throw new Error('renderer gone')
      },
    }) as unknown as Inspector
    const emulation = new ViewportEmulation(failing)
    const laptop = placePreview('laptop', area(1200, 800)).emulation
    const origError = console.error
    console.error = () => undefined
    try {
      await emulation.apply(laptop)
    } finally {
      console.error = origError
    }
    expect(calls).toBe(1)
    emulation.dispose()
  })

  test('Desktop at 100% clears what a capture cut short left', async () => {
    const { inspector, emitter, sent, idle } = standInInspector()
    const emulation = new ViewportEmulation(inspector)
    emulation.set(null)
    await idle()
    expect(sent).toHaveLength(0)
    emitter.emit('emulationLost')
    await idle()
    expect(sent.map((c) => c.method)).toEqual(['Emulation.clearDeviceMetricsOverride'])
    emulation.dispose()
  })
})
