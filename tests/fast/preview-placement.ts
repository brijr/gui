// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Emulation } from '../../src/main/viewport'
import type { Rect } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const folder = await realpath(await mkdtemp(join(tmpdir(), 'gui-preview-placement-')))
const noop = () => undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => folder,
    getAppPath: () => folder,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
}))

const { ProjectTab } = await import('../../src/main/tab')
const { ViewportEmulation } = await import('../../src/main/viewport')

const CANVAS = 1200
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** A page that lays out at the sizes it's told to only when the test says it's done. */
function slowPage() {
  const pending: (() => void)[] = []
  let wake: () => void = noop
  const page = {
    /** How wide it's drawn; null while it fills its view */
    drawn: null as number | null,
    /** Every size it was asked to lay out at */
    sent: [] as (number | null)[],
    /** When its view was last given a size */
    viewed: Number.NEGATIVE_INFINITY,
    /** The least time it had to draw itself in a new size before it was asked for the next */
    drawing: Number.POSITIVE_INFINITY,
    async asked() {
      while (!pending.length)
        await new Promise<void>((resolve) => {
          wake = resolve
        })
    },
    async land() {
      await page.asked()
      pending.shift()?.()
      await settle()
    },
    /** Lands too, but takes most of a frame over it. */
    async landSlowly() {
      await page.asked()
      await sleep(12)
      await page.land()
    },
  }
  const emulation = new ViewportEmulation(
    Object.assign(new EventEmitter(), {
      exclusive: async <T>(run: () => Promise<T>) => run(),
      command: (_method: string, size?: Emulation) => {
        const drawn = size ? Math.round(size.width * size.scale) : null
        page.sent.push(drawn)
        page.drawing = Math.min(page.drawing, performance.now() - page.viewed)
        return new Promise<void>((resolve) => {
          pending.push(() => {
            page.drawn = drawn
            resolve()
          })
          wake()
        })
      },
    }) as never,
  )
  return { page, emulation }
}

/** A tab with its preview only: `place` asks for a width, as each step of a morph does. */
function openTab() {
  const { page, emulation } = slowPage()
  /** The widths a view was given */
  const widths: number[] = []
  const view = (shown: typeof page) => ({
    setVisible: noop,
    setBounds: ({ width }: Rect) => {
      // Never the page at one scale in a view sized for another. (On its way to the whole
      // canvas the view goes first: the page fills it.)
      if (width !== CANVAS) assert.equal(width, shown.drawn)
      shown.viewed = performance.now()
      widths.push(width)
    },
  })
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    disposed: false,
    placing: false,
    placementWanted: null,
    clipRect: { x: 0, y: 0, width: CANVAS, height: 800 },
    previewClip: { setBounds: noop, setVisible: noop },
    previewShown: true,
    preview: view(page),
    emulation,
  })
  return {
    page,
    widths,
    place(width: number, scale: number | null = 0.5) {
      const emulated = scale && { width: width / scale, height: 800, scale, mobile: false }
      tab.placePreviewView({ x: 0, y: 0, width, height: 400 }, emulated)
      return settle()
    },
    /** Another view in the preview's place, as for another project's page. */
    swap() {
      const next = slowPage()
      Object.assign(tab, { preview: view(next.page), emulation: next.emulation, appliedView: null })
      return next.page
    },
    dispose: () => Object.assign(tab, { disposed: true, placementWanted: null }),
  }
}

try {
  {
    // More sizes are asked for than the page has time to lay out at.
    const { page, widths, place } = openTab()
    await place(1100)
    assert.deepEqual(widths, [])
    for (const width of [900, 600, 300]) {
      await page.asked()
      await place(width + 100)
      await place(width)
      await page.landSlowly()
    }
    await page.landSlowly()
    assert.deepEqual(widths, [1100, 900, 600, 300])
    // The sizes in between are never asked of the page, which has a frame to draw each it is.
    assert.deepEqual(page.sent, widths)
    assert.ok(page.drawing > 15, `only ${page.drawing} ms to draw a size`)
    console.log('A preview that keeps moving with a slow page passed.')
  }

  {
    const { page, widths, place } = openTab()
    for (const width of [1100, 1000, 900]) {
      // Nothing to wait for: each is asked of the page at once.
      await place(width)
      assert.equal(page.sent.at(-1), width)
      await page.land()
    }
    assert.deepEqual(widths, [1100, 1000, 900])
    assert.deepEqual(page.sent, widths)

    // Asked for two at once, a quick page goes straight to the newest: nothing waits. (Again
    // when the computer was too busy for it to be quick.)
    for (let quick = false; !quick; ) {
      const { page, widths, place } = openTab()
      const start = performance.now()
      await place(1100)
      await place(900)
      await page.land()
      quick = performance.now() - start < 8
      if (!quick) continue
      assert.deepEqual(widths, [])
      assert.deepEqual(page.sent, [1100, 900])
      await page.land()
      assert.deepEqual(widths, [900])
    }
    console.log('A preview in step with a quick page passed.')
  }

  {
    // Desktop at 100% asked for while a zoomed size is on its way.
    const { page, widths, place } = openTab()
    await place(1100)
    await place(CANVAS, null)
    await page.landSlowly()
    await page.asked()
    assert.deepEqual(page.sent, [1100, null])
    assert.deepEqual(widths, [1100, CANVAS])
    await page.land()
    console.log('Back to the whole canvas passed.')
  }

  {
    // Another view meanwhile: it waits for a size of its own to land.
    const { page, widths, place, swap } = openTab()
    await place(1100)
    const next = swap()
    await page.land()
    assert.deepEqual(widths, [])
    assert.deepEqual(next.sent, [1100])
    await next.land()
    assert.deepEqual(widths, [1100])

    const closed = openTab()
    await closed.place(1100)
    closed.dispose()
    await closed.page.land()
    assert.deepEqual(closed.widths, [])
    console.log('Another view, or none, passed.')
  }
} finally {
  await rm(folder, { recursive: true, force: true })
}
