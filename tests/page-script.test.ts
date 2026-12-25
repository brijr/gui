import { afterEach, describe, expect, jest, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { WebContents } from 'electron'
import type { Inspector } from '../src/main/inspector'
import { inPage, isEditingText, PAGE_ANSWER_MS } from '../src/main/page-script'
import { filmMotion } from '../src/main/preview-motion'
import { planMotion } from '../src/main/preview-motion-format'

// Electron's own executeJavaScript waits until a page has stopped loading: with one image that
// never answers, for good. Then ⌘Z in a field did nothing and a replay never came back.

const never = () => new Promise<never>(() => {})

interface Page {
  loading: boolean
  /** What the page's script gives, in whichever world it's asked */
  answer: () => Promise<unknown>
}

/** A page as Electron runs scripts in it, and the ways it was asked. */
function openPage({ loading, answer }: Page) {
  const asked: string[] = []
  const evaluated: { expression: string; contextId: number }[] = []
  const worlds: string[] = []
  const command = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'main' } } }
      case 'Page.createIsolatedWorld': {
        const name = String(params.worldName)
        if (!worlds.includes(name)) worlds.push(name)
        return { executionContextId: worlds.indexOf(name) }
      }
      case 'Runtime.evaluate':
        // The page's pixel ratio, asked outside Gui's worlds.
        if (params.contextId === undefined) return { result: { value: 1 } }
        asked.push('inspector')
        evaluated.push(params as (typeof evaluated)[number])
        return { result: { value: await answer() } }
      case 'Page.getLayoutMetrics':
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } }
    }
    throw new Error(`Not in this stand-in: ${method}`)
  }
  const own = async () => {
    asked.push('page')
    return loading ? never() : answer()
  }
  const wc = {
    isDestroyed: () => false,
    isLoadingMainFrame: () => loading,
    executeJavaScript: own,
    executeJavaScriptInIsolatedWorld: own,
    mainFrame: { visibilityState: 'hidden', executeJavaScript: answer },
    debugger: { isAttached: () => true, sendCommand: command },
  } as unknown as WebContents
  return { wc, command, asked, evaluated, worlds }
}

afterEach(() => {
  jest.useRealTimers()
})

/** What `task` gives once the page has had all its time to answer. */
async function afterTheWait<T>(start: () => Promise<T>) {
  jest.useFakeTimers()
  const task = start()
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  jest.advanceTimersByTime(PAGE_ANSWER_MS)
  return task
}

describe('Undo asks where the keyboard is', () => {
  test('of a page still loading, without waiting for it, in a world its scripts cannot reach', async () => {
    for (const editing of [true, false]) {
      const page = openPage({ loading: true, answer: async () => editing })
      expect(await isEditingText(page.wc)).toBe(editing)
      expect(page.asked).toEqual(['inspector'])
      expect(page.worlds).toEqual(['gui-tools'])
    }
  })

  test('of a loaded page as before', async () => {
    for (const editing of [true, false]) {
      const page = openPage({ loading: false, answer: async () => editing })
      expect(await isEditingText(page.wc)).toBe(editing)
      expect(page.asked).toEqual(['page'])
    }
    const gone = openPage({ loading: false, answer: () => Promise.reject(new Error('gone')) })
    expect(await isEditingText(gone.wc)).toBe(false)
  })

  test("a page that can't say never has the agent's change undone", async () => {
    for (const loading of [true, false])
      expect(await afterTheWait(() => isEditingText(openPage({ loading, answer: never }).wc))).toBe(
        true,
      )
    const replaced = openPage({ loading: true, answer: () => Promise.reject(new Error('gone')) })
    expect(await isEditingText(replaced.wc)).toBe(true)
  })
})

describe('a script in the page itself', () => {
  test("doesn't wait for a page still loading", async () => {
    expect(await inPage(openPage({ loading: true, answer: async () => 7 }).wc, '7')).toBe(7)
  })

  test('is given up on when the page is stuck, and when its frame is gone', async () => {
    const stuck = openPage({ loading: true, answer: never })
    expect(await afterTheWait(() => inPage(stuck.wc, '7'))).toBeNull()
    const gone = {
      get mainFrame() {
        throw new Error('Render frame was disposed before WebFrameMain could be accessed')
      },
    } as unknown as WebContents
    expect(await inPage(gone, '7')).toBeNull()
  })
})

test('a replay restarts and traces the motion of a page still loading', async () => {
  const page = openPage({ loading: true, answer: async () => 1 })
  const inspector = {
    command: page.command,
    exclusive: (act: (session: unknown) => Promise<unknown>) =>
      act({ withoutHighlight: (shoot: () => Promise<unknown>) => shoot() }),
    captureScreenshot: () => Promise.reject(new Error('No pictures in this stand-in')),
  } as unknown as Inspector
  const filmed = filmMotion(
    { wc: page.wc, inspector, viewScale: () => 1, assertLoaded: () => {}, input: never },
    planMotion({ play: 'replay', durationMs: 1, frames: 2 }),
  )
  // Awaited first: Bun's `rejects` would block on one that never settles.
  const error = await filmed.catch((reason: unknown) => reason)
  expect(String(error)).toContain('No frame could be captured')
  expect(page.asked).not.toContain('page')
  // Restarted in one world, then traced in the trace's own, all of it.
  expect(page.worlds).toEqual(['gui-tools', 'gui-motion'])
  const [restart, ...trace] = page.evaluated
  expect(restart).toMatchObject({ contextId: 0 })
  expect(trace.length).toBeGreaterThan(1)
  for (const { contextId, expression } of trace) {
    expect(contextId).toBe(1)
    expect(expression).toContain('__guiTrace')
  }
})

test('an edit in a plain HTML project shows while an image never comes', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'static-reload.ts'),
  ])
  expect(result.stdout).toContain('Reloading a page that never finishes loading passed.')
  expect(result.stdout).toContain('Keeping the scroll position passed.')
  expect(result.stderr).toBe('')
}, 10_000)
