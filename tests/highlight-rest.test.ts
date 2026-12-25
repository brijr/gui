import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { WebContents } from 'electron'
import { HIGHLIGHT_MS, Inspector } from '../src/main/inspector'
import { deferred } from './deferred'

beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const settle = async () => {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve()
}
const pass = async (ms: number) => {
  await settle()
  jest.advanceTimersByTime(ms)
  await settle()
}
const AREA = { x: 0, y: 0, width: 9, height: 9 }

function fakePage() {
  const page = {
    outlined: null as unknown,
    draws: 0,
    hides: 0,
    attached: true,
    /** A command waits for this, once */
    slow: {} as Record<string, Promise<unknown> | undefined>,
    hide: (): void => undefined,
  }
  const dbg = Object.assign(new EventEmitter(), {
    isAttached: () => page.attached,
    attach: () => {
      page.attached = true
    },
    detach: () => {
      page.attached = false
    },
    // Not async: Electron throws at once for a page that's gone.
    sendCommand: (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Overlay.highlightNode' || method === 'Overlay.highlightRect') {
        page.outlined = params.backendNodeId ?? 'area'
        page.draws++
      }
      if (method === 'Overlay.hideHighlight') {
        page.hides++
        page.hide()
        page.outlined = null
      }
      const slow = page.slow[method]
      page.slow[method] = undefined
      const size = { pageX: 0, pageY: 0 }
      return (slow ?? Promise.resolve()).then(() => ({
        cssLayoutViewport: size,
        cssVisualViewport: size,
      }))
    },
  })
  const wc = Object.assign(new EventEmitter(), { debugger: dbg, isDestroyed: () => false })
  return { page, inspector: new Inspector(wc as unknown as WebContents, () => 1) }
}

test('an outline goes by itself, an area’s too', async () => {
  const { page, inspector } = fakePage()
  for (const draw of [() => inspector.highlight(7), () => inspector.highlightArea(AREA)]) {
    void draw()
    await pass(HIGHLIGHT_MS - 1)
    expect(page.outlined).not.toBeNull()
    await pass(1)
    expect(page.outlined).toBeNull()
  }
})

test('a new outline has its whole time', async () => {
  const { page, inspector } = fakePage()
  void inspector.highlight(7)
  await pass(HIGHLIGHT_MS - 1)
  void inspector.highlight(8)
  await pass(HIGHLIGHT_MS - 1)
  expect(page.outlined).toBe(8)
  await pass(1)
  expect(page.outlined).toBeNull()
})

test('an outline is held, and has its whole time once let go', async () => {
  const { page, inspector } = fakePage()
  inspector.holdHighlight(true)
  void inspector.highlight(7)
  await pass(HIGHLIGHT_MS * 5)
  expect(page.outlined).toBe(7)
  inspector.holdHighlight(false)
  await pass(HIGHLIGHT_MS - 1)
  expect(page.outlined).toBe(7)
  await pass(1)
  expect(page.outlined).toBeNull()
})

test('agent screenshots neither keep an outline up nor bring it back', async () => {
  const { page, inspector } = fakePage()
  void inspector.highlight(7)
  const shoot = (shot: Promise<void>) =>
    inspector.exclusive((session) => session.withoutHighlight(() => shot))
  await pass(HIGHLIGHT_MS - 1)
  await shoot(Promise.resolve())
  expect(page.outlined).toBe(7)
  // The next one is still on when the outline's time is up.
  const shot = deferred<void>()
  const second = shoot(shot.promise)
  await pass(1)
  shot.resolve()
  await second
  expect(page.outlined).toBeNull()
  await shoot(Promise.resolve())
  expect(page).toMatchObject({ outlined: null, draws: 2 })
})

test('an outline waiting for its turn is not taken down before it shows', async () => {
  const { page, inspector } = fakePage()
  void inspector.highlight(7)
  await settle()
  const busy = deferred<void>()
  void inspector.exclusive(() => busy.promise)
  void inspector.highlight(8)
  inspector.holdHighlight(true)
  inspector.holdHighlight(false)
  await pass(HIGHLIGHT_MS * 2)
  busy.resolve()
  await settle()
  expect(page.outlined).toBe(8)
})

test('cleared or closed, nothing is left to run', async () => {
  for (const end of ['clearHighlight', 'dispose'] as const) {
    const { page, inspector } = fakePage()
    void inspector.highlight(7)
    await settle()
    void inspector[end]()
    await settle()
    const { hides } = page
    expect(jest.getTimerCount()).toBe(0)
    await pass(HIGHLIGHT_MS * 2)
    expect(page.hides).toBe(hides)
  }
})

test('an outline that comes too late is not drawn', async () => {
  // Waiting for its turn, for the page to be ready, or for how far it's scrolled.
  for (const step of ['turn', 'Overlay.enable', 'Page.getLayoutMetrics'])
    for (const end of ['clearHighlight', 'dispose'] as const) {
      const { page, inspector } = fakePage()
      const wait = deferred<void>()
      if (step === 'turn') void inspector.exclusive(() => wait.promise)
      else page.slow[step] = wait.promise
      const late = inspector.highlightArea(AREA)
      await settle()
      void inspector[end]()
      wait.resolve()
      await late
      await settle()
      expect(page).toMatchObject({ outlined: null, draws: 0, attached: end === 'clearHighlight' })
      expect(jest.getTimerCount()).toBe(0)
    }
})

test('a page that closed meanwhile is left alone', async () => {
  const { page, inspector } = fakePage()
  page.hide = () => {
    throw new Error('Object has been destroyed')
  }
  void inspector.highlight(7)
  await pass(HIGHLIGHT_MS)
  expect(page.hides).toBe(1)
  await inspector.clearHighlight()
})

test('a tab’s outline rests, and only the user brings it back', async () => {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'highlight-rest.ts'),
  ])
  expect(stdout.match(/passed\./g)).toHaveLength(5)
  expect(stderr).toBe('')
}, 10_000)
