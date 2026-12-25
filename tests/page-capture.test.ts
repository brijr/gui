import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { CaptureInterrupted } from '../src/main/errors'
import { awaitCapture, copyShown, ownScriptsCame, whileDrawing } from '../src/main/page-capture'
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
