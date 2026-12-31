// Isolated process, run by tests/resized-keyboard.test.ts for a Mac and for Windows (Linux is the same).
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import * as platform from '../../src/shared/platform'
import type { Rect } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const system = process.argv[2]
const mac = system === 'mac'
mock.module('../../src/shared/platform', () => ({
  ...platform,
  IS_MAC: mac,
  IS_WINDOWS: !mac,
  IS_LINUX: false,
}))
type Who = 'chat' | 'page' | 'terminal' | null
const desk: { keyboard: Who } = { keyboard: null }
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  webContents: { getFocusedWebContents: () => desk.keyboard },
}))
const { ChatPanel } = await import('../../src/main/tab-chat-panel')

const { setTimeout: later, clearTimeout: never } = globalThis
let timers: { due: () => void; ms: number }[] = []
Object.assign(globalThis, {
  setTimeout: (due: () => void, ms: number) => {
    const timer = { due, ms }
    timers.push(timer)
    return timer
  },
  clearTimeout: (timer: unknown) => {
    timers = timers.filter((each) => each !== timer)
  },
})
/** The wait after the last resize is over. */
const settle = () => {
  const due = timers
  timers = []
  for (const timer of due) timer.due()
}

/**
 * A tab whose floating chat lies at the bottom of its window, and has the keyboard. Placing it is
 * the panel's own work, tested elsewhere: here it goes to the bottom of the canvas last reported.
 */
function opening() {
  desk.keyboard = 'chat'
  timers = []
  const at = { inFront: true, shown: true, active: true, gave: 0 }
  let size = [1440, 920]
  let canvas = 920
  const box = (): Rect => ({ x: 12, y: canvas - 200, width: 380, height: 190 })
  let bounds = box()
  const chatView = {
    getBounds: () => bounds,
    getVisible: () => at.shown,
    webContents: {
      focus: () => {
        at.gave++
        desk.keyboard = 'chat'
      },
    },
  }
  const tab = {
    disposed: false,
    chatView,
    host: {
      win: { isFocused: () => at.inFront, getContentSize: () => size },
      isActive: () => at.active,
    },
  }
  const panel = Reflect.construct(ChatPanel, [tab])
  Object.assign(panel, {
    placeChat: () => {
      bounds = box()
    },
    syncCover: () => undefined,
    syncSeen: () => undefined,
    leftChat: () => undefined,
  })
  /** The window has its new size: a chat outside it loses the keyboard before anyone is told. */
  const resized = (width: number, height: number) => {
    size = [width, height]
    const { x, y } = bounds
    if (desk.keyboard === 'chat' && (x >= width || y >= height)) {
      if (!mac) desk.keyboard = null
      panel.keyboardLeft()
    }
    panel.layoutChat()
  }
  /** The window's page says where its canvas is now, and the chat follows. */
  const reported = (height = size[1] ?? 0) => {
    canvas = height
    panel.layoutChat()
  }
  const goes = (who: Who) => {
    desk.keyboard = who
    panel.keyboardLeft()
  }
  return { at, tab, panel, resized, reported, goes }
}

{
  const { at, resized, reported } = opening()
  resized(960, 640)
  assert.equal(desk.keyboard, mac ? 'chat' : null)
  reported()
  // Not yet: more resizes may come.
  assert.equal(at.gave, 0)
  settle()
  assert.equal(desk.keyboard, 'chat')
  // On a Mac it never went, and nobody touches it.
  assert.equal(at.gave, mac ? 0 : 1)
  // Once: whatever the keyboard does afterwards isn't this one's business.
  desk.keyboard = null
  reported()
  settle()
  assert.equal(at.gave, mac ? 0 : 1)
}
if (mac) {
  // Gone from the chat for another reason, it stays gone.
  const { at, resized, reported, panel } = opening()
  resized(960, 640)
  desk.keyboard = null
  panel.keyboardLeft()
  reported()
  settle()
  assert.equal(at.gave, 0)
}
if (!mac) {
  {
    // A computer so busy that the page's word comes long after the resize: then, not into the void.
    const { at, resized, reported } = opening()
    resized(960, 640)
    settle()
    assert.equal(at.gave, 0)
    reported()
    settle()
    assert.equal(at.gave, 1)
  }
  {
    // The window's edge dragged: many in a row, and it comes back once, at the end.
    const { at, resized, reported } = opening()
    for (const height of [660, 440, 430, 420, 700, 380]) {
      resized(960, height)
      reported()
      assert.equal(timers.length, 1)
    }
    assert.equal(at.gave, 0)
    assert.ok((timers[0]?.ms ?? 0) >= 60)
    settle()
    assert.equal(at.gave, 1)
  }
  {
    // Shrunk by less, the chat stays in sight and keeps it: there's nothing to do.
    const { at, resized, reported } = opening()
    resized(1300, 800)
    reported()
    assert.equal(timers.length, 0)
    assert.equal(at.gave, 0)
  }
  for (const [what, change] of Object.entries({
    'the user went to the page': () => (desk.keyboard = 'page'),
    'the user went to the terminal': () => (desk.keyboard = 'terminal'),
    'another window or program is in front': ({ at }) => (at.inFront = false),
    'the chat is hidden, or under a sheet': ({ at }) => (at.shown = false),
    'another tab is in front': ({ at }) => (at.active = false),
    'the chat has a window of its own': ({ panel }) => Reflect.set(panel, 'popout', {}),
    'the tab is closed': ({ tab }) => (tab.disposed = true),
  } satisfies Record<string, (opened: ReturnType<typeof opening>) => unknown>)) {
    const opened = opening()
    opened.resized(960, 640)
    opened.reported()
    change(opened)
    settle()
    assert.equal(opened.at.gave, 0, what)
    // Nor later, once that's over.
    Object.assign(opened.at, { inFront: true, shown: true, active: true })
    Reflect.set(opened.panel, 'popout', null)
    opened.tab.disposed = false
    desk.keyboard = null
    opened.reported()
    settle()
    assert.equal(opened.at.gave, 0, `${what}, and back`)
  }
  for (const who of ['page', 'terminal', null] as const) {
    // It wasn't in the chat, or left it before: the resize gives the chat nothing.
    const { at, resized, reported, goes } = opening()
    goes(who)
    resized(960, 640)
    reported()
    settle()
    assert.equal(desk.keyboard, who)
    assert.equal(at.gave, 0)
  }
  {
    // Lost to another program in that moment: that isn't the resize's doing.
    const { at, resized, reported } = opening()
    at.inFront = false
    resized(960, 640)
    at.inFront = true
    reported()
    settle()
    assert.equal(at.gave, 0)
  }
  {
    // Narrower than where a sidebar on the right was.
    const { at, panel, reported } = opening()
    const { chatView, host } = Reflect.get(panel, 'tab')
    chatView.getBounds = () => ({ x: 1120, y: 0, width: 320, height: 920 })
    host.win.getContentSize = () => [960, 920]
    desk.keyboard = null
    panel.keyboardLeft()
    chatView.getBounds = () => ({ x: 640, y: 0, width: 320, height: 920 })
    reported()
    settle()
    assert.equal(at.gave, 1)
  }
  {
    // Closed meanwhile: nothing is asked of a window that's gone.
    const { at, panel, resized } = opening()
    resized(960, 640)
    Object.assign(panel, { endDrag: () => undefined, closePopout: () => undefined })
    panel.dispose()
    assert.equal(timers.length, 0)
    assert.equal(at.gave, 0)
  }
}
Object.assign(globalThis, { setTimeout: later, clearTimeout: never })
console.log(`Smaller window on ${system} passed.`)
process.exit(0)
