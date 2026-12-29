// Isolated process: the Electron stub must not replace modules used by other fast tests.
// Each guide keeps its line: the guides' own page (guides-main.ts) opens a window for it in main
// (guides.ts), also when it comes while another one opens, and after that page crashed.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GuideStrips, RulerGuide } from '../../src/shared/types'

const userData = await realpath(await mkdtemp(join(tmpdir(), 'gui-guides-lines-')))
const noop = () => undefined

type Answer = { action: string; createWindow?: (options: unknown) => unknown }
class Contents extends EventEmitter {
  closed = false
  isDestroyed = () => this.closed
  close() {
    this.closed = true
  }
  focus = noop
  isFocused = () => false
  handler: (details: { url: string; frameName: string }) => Answer = () => ({ action: 'deny' })
  setWindowOpenHandler(handler: Contents['handler']) {
    this.handler = handler
  }
  /** What its page listens with, once loaded */
  listener: ((state: GuideStrips) => void) | null = null
  send(_channel: string, state: GuideStrips) {
    this.listener?.(state)
  }
}
/** The guides' pages there have been: one each time the rulers go on. */
const pages: Contents[] = []
const page = () => pages.at(-1) as Contents
class FakeView {
  webContents: Contents
  constructor(options: { webContents?: Contents }) {
    this.webContents = options.webContents ?? new Contents()
    if (!options.webContents) pages.push(this.webContents)
  }
  setBackgroundColor = noop
  setBounds = noop
  getBounds = () => ({ x: 97, y: 0, width: 7, height: 600 })
  setVisible = noop
}
mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => userData },
  nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
  WebContentsView: FakeView,
}))
mock.module('../../src/main/renderer', () => ({
  PRELOAD: '',
  guardAppContents: noop,
  loadRenderer: async () => undefined,
}))

/** Runs while the page's next window opens, when main can still say more */
let meanwhile: (() => void) | null = null
let opening = false
const element = () => ({ style: {}, addEventListener: noop, append: noop })
Object.assign(globalThis, {
  window: {
    addEventListener: noop,
    gui: {
      onGuideStrips: (listener: Contents['listener']) => {
        page().listener = listener
      },
    },
    // As in Chromium: from inside another one, it opens nothing and main isn't asked.
    open: (url: string, frameName: string) => {
      if (opening) return null
      opening = true
      try {
        const answer = page().handler({ url: url || 'about:blank', frameName })
        if (answer.action !== 'allow') return null
        const contents = new Contents()
        answer.createWindow?.({ webContents: contents })
        const said = meanwhile
        meanwhile = null
        said?.()
        const document = { documentElement: element(), body: element(), createElement: element }
        return {
          document,
          get closed() {
            return contents.closed
          },
        }
      } finally {
        opening = false
      }
    },
  },
})
let loads = 0
/** Loads the page, or loads it again: it starts over. */
async function load() {
  const module = `../../src/renderer/src/guides-main.ts?${++loads}`
  await import(module)
  assert.ok(page().listener)
  page().emit('did-finish-load')
}

const { Guides } = await import('../../src/main/guides')
const { flushPrefsSync, setPrefs } = await import('../../src/main/prefs')

const x = (at: number): RulerGuide => ({ axis: 'x', at })
const box = { x: 0, y: 0, width: 800, height: 600 }
const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

// A tab with the rulers on, and the views in its window.
const anchor = {}
const children: unknown[] = [anchor]
const host = {
  children,
  addChildView: (view: unknown, at: number) => children.splice(at, 0, view),
  removeChildView: (view: unknown) => children.splice(children.indexOf(view), 1),
}
let focused = 0
setPrefs({ rulers: true })
const guides = new Guides(() => anchor as never, {
  inspector: { nodeAt: async () => null } as never,
  scale: () => 1,
  root: () => join(userData, 'project'),
  sendChrome: noop,
  relayout: () => guides.place(host as never, box, box),
  focusPage: () => focused++,
  showMenu: noop,
})
/** The windows over the page: one for each guide, and one kept ready for a drag. */
const lines = () => children.filter((view): view is FakeView => view instanceof FakeView)

try {
  guides.place(host as never, box, box)
  await load()
  assert.equal(lines().length, 1)
  const [first] = lines()
  guides.change({ add: [x(100)], remove: [] })
  assert.equal(lines().length, 2)

  // Guides that come while another one's window opens get theirs too, one each.
  meanwhile = () => {
    guides.change({ add: [x(300)], remove: [] })
    guides.change({ add: [x(400)], remove: [] })
  }
  guides.change({ add: [x(200)], remove: [] })
  assert.equal(meanwhile, null)
  assert.equal(guides.list().length, 4)
  assert.equal(lines().length, 5)
  assert.ok(first && lines().includes(first), 'A line that stays keeps its window')

  // One removed meanwhile gets none, and the last word counts.
  meanwhile = () => guides.change({ add: [], remove: [x(500), x(100)] })
  guides.change({ add: [x(500)], remove: [] })
  assert.equal(guides.list().length, 3)
  assert.equal(lines().length, 4)

  // The page crashes, and its windows with it: they leave Gui's window, the guide held is let
  // go, and the page loaded again opens new ones.
  const before = lines()
  guides.stripPointer('2', 'down', { x: 3, y: 10 })
  page().emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
  assert.equal(lines().length, 0)
  assert.ok(before.every((view) => view.webContents.closed))
  assert.equal(focused, 1)
  await tick()
  await load()
  assert.equal(guides.list().length, 3)
  assert.equal(lines().length, 4)
  assert.ok(lines().every((view) => !before.includes(view)))
  guides.rulerDrag('y', 'move', { x: 10, y: 200 })
  guides.rulerDrag('y', 'end', { x: 10, y: 200 })
  await tick()
  assert.equal(guides.list().length, 4)
  assert.equal(lines().length, 5)

  // Rulers off and on: another page. What's still heard of the old one leaves its lines alone.
  const old = page()
  setPrefs({ rulers: false })
  assert.equal(lines().length, 0)
  assert.ok(old.closed)
  setPrefs({ rulers: true })
  await load()
  assert.equal(lines().length, 5)
  old.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
  assert.equal(lines().length, 5)

  // Rulers off, or the project closed, while a line opens: none is left over.
  meanwhile = () => setPrefs({ rulers: false })
  guides.change({ add: [x(600)], remove: [] })
  assert.equal(lines().length, 0)
  setPrefs({ rulers: true })
  await load()
  assert.equal(lines().length, 6)
  const open = lines()
  meanwhile = () => guides.dispose()
  guides.change({ add: [x(700)], remove: [] })
  assert.equal(lines().length, 0)
  assert.ok(open.every((view) => view.webContents.closed))
  console.log('Guides keep their lines passed.')
} finally {
  // A change still being saved would look for the folder after it's gone.
  flushPrefsSync()
  await rm(userData, { recursive: true, force: true })
}
