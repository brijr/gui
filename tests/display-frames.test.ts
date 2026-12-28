import { expect, test } from 'bun:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BrowserWindow, WebContents } from 'electron'
import { DockMorph } from '../src/main/dock-morph'
import { onDisplayFrames } from '../src/main/panel-flight'
import { PreviewMorph } from '../src/main/preview-morph'

// What moves together in a window steps on its page's frames (src/main/panel-flight.ts). On a
// slow Mac they come too far apart, and a timer covers for them. The pages here send none at all.

/** A window's page that never draws. */
const slowPage = () => ({ send() {}, isDestroyed: () => false }) as unknown as WebContents

/** Holds this thread, as laying out a window does on a slow Mac. */
function busy(ms: number) {
  const until = performance.now() + ms
  while (performance.now() < until);
}

test('what moves on one page’s frames steps in the same moment, however late the frames are', async () => {
  const page = slowPage()
  const turns: string[][] = []
  let turn: string[] | null = null
  const times = new Map<string, number[]>()
  const step = (name: string) => (now: number) => {
    if (!turn) {
      turn = []
      turns.push(turn)
      queueMicrotask(() => {
        turn = null
      })
    }
    turn.push(name)
    times.set(name, [...(times.get(name) ?? []), now])
  }
  const stopChat = onDisplayFrames(page, step('chat'))
  busy(8)
  const stopPreview = onDisplayFrames(page, step('preview'))
  await sleep(200)
  stopChat()
  stopPreview()
  const count = turns.length
  expect(count).toBeGreaterThan(3)
  expect(turns).toEqual(Array.from({ length: count }, () => ['chat', 'preview']))
  expect(times.get('chat')).toEqual(times.get('preview') as number[])

  // Both stopped, nothing goes on stepping.
  await sleep(60)
  expect(turns).toHaveLength(count)
})

test('the chat docking and the preview beside it never come apart on a slow Mac', async () => {
  const page = slowPage()
  const card = { x: 0, y: 0, width: 400, height: 500 }
  const sidebar = { x: 0, y: 0, width: 400, height: 1000 }
  const wide = { rect: { x: 0, y: 0, width: 1000, height: 800 }, scale: 1, frame: null }
  const narrow = { rect: { x: 0, y: 0, width: 600, height: 800 }, scale: 1, frame: null }
  let chat = 0
  let preview = 0
  let resting = 0
  const dock = new DockMorph({
    frames: page,
    from: 0,
    frame: () => {
      chat = (dock.place(card, sidebar).height - card.height) / (sidebar.height - card.height)
      // Placing the chat takes a while, before it's the preview's turn.
      busy(12)
    },
    rest: () => {
      chat = 1
      resting++
    },
  })
  const morph = new PreviewMorph({
    window: () => ({ webContents: page }) as unknown as BrowserWindow,
    send() {},
    layout() {},
    apply: ({ rect }) => {
      preview = (wide.rect.width - rect.width) / (wide.rect.width - narrow.rect.width)
    },
    moving: () => dock.release(),
    ended: () => {
      preview = 1
      resting++
    },
  })
  morph.place(wide)
  dock.to(1)
  morph.request('dock', true)
  dock.hold()
  busy(8)
  morph.place(narrow)

  let steps = 0
  let apart = 0
  const until = performance.now() + 5000
  while (resting < 2 && performance.now() < until) {
    // Between two of main's turns, as the screen would show them.
    await new Promise((resolve) => setImmediate(resolve))
    if (chat > 0 && chat < 1) steps++
    apart = Math.max(apart, Math.abs(chat - preview))
  }
  dock.stop()
  morph.dispose()
  expect(resting).toBe(2)
  expect(steps).toBeGreaterThan(5)
  expect(apart).toBeLessThan(0.02)
})
