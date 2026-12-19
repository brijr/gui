import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { Inspector } from '../src/main/inspector'
import { placePreview, ViewportEmulation, zoomed } from '../src/main/viewport'
import { FRAME_LABEL_HEIGHT, FRAME_MARGIN } from '../src/shared/layout'
import {
  customViewportOf,
  frameLabel,
  frameViewport,
  isCustomViewport,
  MAX_PRESET_NAME,
  MAX_VIEWPORT_PRESETS,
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

  test('zooms like a device frame: down to 25%, up to fitting again', () => {
    const window = area(1200, 800)
    // Fitting is 67.4%: a step out is Chrome's 67%, then 50%.
    const out = zoomed('1080x1080', window, null, -1)
    expect(out).toBe(0.67)
    expect(zoomed('1080x1080', window, 0.67, -1)).toBe(0.5)
    expect(placePreview('1080x1080', window, 0.5).emulation?.scale).toBe(0.5)
    expect(zoomed('1080x1080', window, 0.67, 1)).toBeNull()
    expect(zoomed('1080x1080', window, null, 1)).toBeUndefined()
    expect(zoomed('1080x1080', window, 0.5, 0)).toBeNull()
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
