import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { CaptureInterrupted } from '../src/main/errors'
import {
  awaitCapture,
  copyShown,
  ownScriptsCame,
  setPageBounds,
  setPageShown,
  whileDrawing,
} from '../src/main/page-capture'
import { viewportRect } from '../src/shared/coords'

// Chromium draws the page at a capture's clip and scale until the capture comes back; one the
// page reloads under never does. The capture gives up then, and the viewport is sent again.

/** A preview whose capture waits until `answer` is called. */
function standInCapture() {
  const wc = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  let answer: (data: string) => void = () => {}
  const sent = new Promise<{ data: string }>((resolve) => {
    answer = (data) => resolve({ data })
  })
  let lost = 0
  const shot = awaitCapture(wc as unknown as WebContents, sent, 15_000, () => lost++)
  return { wc, shot, answer, lost: () => lost }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('a page capture', () => {
  test('comes back as Chromium answers it, leaving the emulation alone', async () => {
    const { wc, shot, answer, lost } = standInCapture()
    answer('png')
    expect(await shot).toEqual({ data: 'png' })
    expect(lost()).toBe(0)
    // Done with the page's events.
    expect(wc.listenerCount('did-navigate')).toBe(0)
    expect(wc.listenerCount('render-process-gone')).toBe(0)
  })

  test('a reload under it ends it at once and has the viewport sent again', async () => {
    const { wc, shot, answer, lost } = standInCapture()
    const failed = shot.catch((error: unknown) => error)
    wc.emit('did-navigate', {}, 'http://localhost:4322/')
    expect(await failed).toBeInstanceOf(CaptureInterrupted)
    expect(lost()).toBe(1)
    // Should Chromium answer after all, it put back the emulation it started with: again.
    answer('late')
    await tick()
    expect(lost()).toBe(2)
  })

  test('so does the page process going away', async () => {
    const { wc, shot, lost } = standInCapture()
    const failed = shot.catch((error: unknown) => error)
    wc.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(await failed).toBeInstanceOf(CaptureInterrupted)
    expect(lost()).toBe(1)
  })
})

// Done with a capture, Chromium gives the page the size it had when the capture began, whatever
// its view was given meanwhile: a page left and come back to in a smaller window stayed laid
// out for the larger one until the next resize.
describe('a view resized under a capture', () => {
  /** A page's view that is 1440 × 840, and how large its page is laid out (as Chromium does it). */
  function standInView() {
    const answers: ((refused?: Error) => void)[] = []
    let gone = false
    let shown = true
    const wc = Object.assign(new EventEmitter(), { isDestroyed: () => gone })
    let bounds = { x: 0, y: 80, width: 1440, height: 840 }
    let page = '1440x840'
    const laidOut: string[] = []
    const layOut = (size: string) => {
      if (size !== page) laidOut.push(size)
      page = size
    }
    const view = {
      webContents: wc as unknown as WebContents,
      getBounds: () => bounds,
      // The page hears only of a size that is news to its view.
      setBounds: (next: typeof bounds) => {
        const was = bounds
        bounds = next
        if (shown && (next.width !== was.width || next.height !== was.height))
          layOut(`${next.width}x${next.height}`)
      },
    }
    return {
      view,
      wc,
      laidOut,
      bounds: () => bounds,
      close: () => {
        gone = true
      },
      capture() {
        const began = page
        const sent = new Promise<void>((resolve, reject) => {
          answers.push((refused) => {
            if (refused) return reject(refused)
            // Chromium's own: the view knows nothing of it.
            page = began
            resolve()
          })
        })
        return awaitCapture(wc as unknown as WebContents, sent, 15_000, () => {})
      },
      async answer(refused?: Error) {
        answers.shift()?.(refused)
        await tick()
      },
      page: () => page,
      seen(on: boolean) {
        shown = on
        setPageShown(view, on)
      },
    }
  }
  const small = { x: 0, y: 80, width: 960, height: 560 }

  test('has its page laid out at its own size once the capture is over', async () => {
    const { view, capture, answer, page, laidOut, bounds } = standInView()
    void capture()
    setPageBounds(view, small)
    await answer()
    expect(page()).toBe('960x560')
    expect(bounds()).toEqual(small)
    // Heard once more, not by way of some other size.
    expect(laidOut).toEqual(['960x560', '960x560'])
  })

  test('at the last of several sizes, moved since or not', async () => {
    const { view, capture, answer, page, laidOut, bounds } = standInView()
    void capture()
    setPageBounds(view, { ...small, width: 1200 })
    setPageBounds(view, small)
    setPageBounds(view, { ...small, x: 40 })
    laidOut.length = 0
    await answer()
    expect(page()).toBe('960x560')
    expect(bounds()).toEqual({ ...small, x: 40 })
    expect(laidOut).toEqual(['960x560'])
  })

  test('once Chromium is done, however long ago Gui gave up on the capture', async () => {
    const { view, wc, capture, answer, page } = standInView()
    const shot = capture().catch((error: unknown) => error)
    setPageBounds(view, small)
    wc.emit('did-navigate', {}, 'http://localhost:4322/')
    expect(await shot).toBeInstanceOf(CaptureInterrupted)
    // The next capture is on its way when the first is answered, and ends as it began.
    void capture()
    setPageBounds(view, { ...small, height: 480 })
    await answer()
    await answer()
    expect(page()).toBe('960x480')
  })

  test('is left alone when it only moved, has its old size back, or its page is gone', async () => {
    const calls = async (act: (page: ReturnType<typeof standInView>) => void) => {
      const page = standInView()
      void page.capture()
      act(page)
      let count = 0
      const { setBounds } = page.view
      page.view.setBounds = (next) => {
        count++
        setBounds(next)
      }
      await page.answer()
      return { count, laidOut: page.laidOut }
    }
    const moved = await calls(({ view }) => setPageBounds(view, { ...view.getBounds(), x: 40 }))
    expect(moved).toEqual({ count: 0, laidOut: [] })
    const back = await calls(({ view }) => {
      const full = view.getBounds()
      setPageBounds(view, small)
      setPageBounds(view, full)
    })
    expect(back.laidOut).toEqual(['960x560', '1440x840'])
    const closed = await calls(({ view, close }) => {
      setPageBounds(view, small)
      close()
    })
    expect(closed.count).toBe(0)
  })

  test('once it is back on screen, if the capture ended while it was off', async () => {
    const { view, capture, answer, page, laidOut, seen } = standInView()
    void capture()
    setPageBounds(view, small)
    seen(false)
    await answer()
    // Another begun and ended meanwhile changes nothing of it.
    void capture()
    await answer()
    laidOut.length = 0
    seen(true)
    expect(page()).toBe('960x560')
    expect(laidOut).toEqual(['960x560'])
    // Once is enough.
    seen(false)
    seen(true)
    expect(laidOut).toEqual(['960x560'])
  })

  test('only at the end of the capture, if it is back on screen before', async () => {
    const { view, capture, answer, page, laidOut, seen } = standInView()
    void capture()
    seen(false)
    setPageBounds(view, small)
    seen(true)
    expect(laidOut).toEqual([])
    await answer()
    expect(page()).toBe('960x560')
  })

  test('as is one only made lower, and one whose last capture was refused', async () => {
    const { view, capture, answer, page } = standInView()
    const refused = capture().catch((error: unknown) => error)
    await answer(new Error('Unable to capture screenshot'))
    expect(await refused).toBeInstanceOf(Error)
    void capture()
    setPageBounds(view, { ...view.getBounds(), height: 560 })
    await answer()
    expect(page()).toBe('1440x560')
  })

  test('has nothing said again for a later capture, or without one', async () => {
    const { view, capture, answer, laidOut } = standInView()
    void capture()
    setPageBounds(view, small)
    await answer()
    laidOut.length = 0
    void capture()
    await answer()
    expect(laidOut).toEqual([])
    setPageBounds(view, { ...small, height: 480 })
    await tick()
    expect(laidOut).toEqual(['960x480'])
  })
})

// Chromium draws no frames for a page behind another tab or in a hidden window, and answers a
// wheel only by drawing one: the agent's scroll there waited 15 s and failed.
describe('a page made to draw', () => {
  /** A page, and what was asked of its capturePage. */
  function standInPage({ seen = false, fails = false } = {}) {
    const copies: unknown[][] = []
    let onCopy = () => {}
    const now = { seen, gone: false }
    const wc = {
      isDestroyed: () => now.gone,
      get mainFrame() {
        return { visibilityState: now.seen ? 'visible' : 'hidden' }
      },
      capturePage: async (...args: unknown[]) => {
        copies.push(args)
        onCopy()
        if (fails) throw new Error('UnknownVizError')
        return {}
      },
    } as unknown as WebContents
    /** Resolves as the page draws its `count`th frame */
    const drawn = (count: number) =>
      new Promise<string>((resolve) => {
        onCopy = () => {
          if (copies.length === count) resolve('answered')
        }
      })
    return { wc, copies, now, drawn }
  }

  test('out of sight, a pixel is copied until it answers, and the page stays hidden', async () => {
    const { wc, copies, drawn } = standInPage()
    expect(await whileDrawing(wc, true, () => drawn(3))).toBe('answered')
    expect(copies).toHaveLength(3)
    for (const copy of copies)
      expect(copy).toEqual([{ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true }])
    // Nothing goes on after.
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(copies).toHaveLength(3)
  })

  test('on screen, nothing is copied: the page draws by itself', async () => {
    const { wc, copies } = standInPage({ seen: true })
    const slow = () => new Promise((resolve) => setTimeout(resolve, 120, 'answered'))
    expect(await whileDrawing(wc, false, slow)).toBe('answered')
    expect(copies).toEqual([])
  })

  test('a picture taken while Electron calls it visible leaves it hidden too', async () => {
    const { wc, copies } = standInPage({ seen: true })
    await copyShown(wc, viewportRect(0, 0, 40, 30), { width: 80, height: 60 }, 1)
    expect(copies).toEqual([[{ x: 0, y: 0, width: 40, height: 30 }, { stayHidden: true }]])
  })

  test('one that goes out of sight meanwhile is made to draw from then on', async () => {
    const { wc, copies, now, drawn } = standInPage({ seen: true })
    const answer = whileDrawing(wc, false, () => drawn(2))
    now.seen = false
    // Electron calls a page visible while it's copied: it goes on all the same.
    const calledVisible = setInterval(() => {
      if (copies.length > 0) now.seen = true
    }, 1)
    expect(await answer).toBe('answered')
    clearInterval(calledVisible)
  })

  test('a failure comes through, and ends the copies', async () => {
    const { wc, copies } = standInPage()
    const failing = whileDrawing(wc, true, () => Promise.reject(new Error('timed out')))
    expect(await failing.catch((error: Error) => error.message)).toBe('timed out')
    const { length } = copies
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(copies).toHaveLength(length)
  })

  test('copies that fail, or a page that closes, leave the answer to come as it would', async () => {
    const failing = standInPage({ fails: true })
    expect(await whileDrawing(failing.wc, true, () => failing.drawn(2))).toBe('answered')
    const closing = standInPage()
    closing.now.gone = true
    expect(await whileDrawing(closing.wc, true, async () => 'answered')).toBe('answered')
    expect(closing.copies).toEqual([])
  })
})

describe('whether a page has all of its own scripts', () => {
  const HERE = 'http://localhost:5173'
  type Script = { src?: string; type?: string; async?: boolean; noModule?: boolean }

  /** Asks a page with these scripts, of which those in `came` have loaded */
  const asked = (scripts: Script[], came: string[] = []) => {
    const page = {
      document: { scripts: scripts.map((script) => ({ src: '', type: '', ...script })) },
      location: { origin: HERE },
      performance: { getEntriesByName: (name: string) => (came.includes(name) ? [name] : []) },
    }
    const command = async (method: string, params?: { expression?: string }) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
      const run = new Function(...Object.keys(page), `return ${params?.expression}`)
      return { result: { value: run(...Object.values(page)) } }
    }
    return ownScriptsCame({ command } as never)
  }

  test('one still on its way counts, unless it is another site’s', async () => {
    const own = { src: `${HERE}/main.js` }
    expect(await asked([])).toBe(true)
    expect(await asked([own])).toBe(false)
    expect(await asked([own], [own.src])).toBe(true)
    const widget = { src: 'https://widget.example/w.js', async: true }
    expect(await asked([widget, { ...widget, type: 'module' }])).toBe(true)
    expect(await asked([{ src: `${HERE}/old.js`, noModule: true }])).toBe(true)
  })

  test('inline ones and modules that came before the page was ready don’t', async () => {
    const vite = { src: `${HERE}/@vite/client`, type: 'module' }
    expect(await asked([{}, { type: 'module' }, vite], [vite.src])).toBe(true)
  })

  // What it imports may still be loading, with the page blank.
  test('an async module always does: React Router’s inline one, and React’s with an address', async () => {
    expect(await asked([{ type: 'module', async: true }])).toBe(false)
    const react = { src: `${HERE}/client.js`, type: 'module', async: true }
    expect(await asked([react], [react.src])).toBe(false)
  })
})
