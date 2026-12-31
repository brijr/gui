/// <reference types="vite/client" />
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as platform from '../src/shared/platform'

// When a drawer terminal draws, counted in frames, and what it types for a paste: the real
// mountTerminal and Ghostty, on a page and a clock made up here.

const FRAME = 16

let now = 0
let nextId = 1
const frames = new Map<number, () => void>()
const timers = new Map<number, { at: number; run: () => void; every?: number }>()
const clock = {
  requestAnimationFrame: (run: () => void) => {
    frames.set(nextId, run)
    return nextId++
  },
  cancelAnimationFrame: (id: number) => void frames.delete(id),
  setTimeout: (run: () => void, wait = 0) => {
    timers.set(nextId, { at: now + wait, run })
    return nextId++
  },
  setInterval: (run: () => void, every: number) => {
    timers.set(nextId, { at: now + every, run, every })
    return nextId++
  },
  clearTimeout: (id: number) => void timers.delete(id),
  clearInterval: (id: number) => void timers.delete(id),
}
/** Lets time go by, a frame at a time; a covered window gets its timers but no frames. */
async function pass(ms: number, { covered = false } = {}) {
  for (const end = now + ms; now < end; ) {
    now += FRAME
    for (const [id, timer] of [...timers]) {
      if (timer.at > now || !timers.has(id)) continue
      if (timer.every) timer.at = now + timer.every
      else timers.delete(id)
      timer.run()
    }
    if (!covered) {
      const due = [...frames.values()]
      frames.clear()
      for (const run of due) run()
    }
    // Links are found in promises.
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
}

/** A terminal row's height, as the font below measures. */
const ROW = 16

interface Mark {
  x: number
  y: number
  /** What was drawn there, in which color */
  what: string
}

/** An element, or the document. */
class FakeElement extends EventTarget {
  /** What a canvas shows, by row: the boxes and the text on it that no later box covers. */
  marks = new Map<number, Mark[]>()
  style: Record<string, string> = {}
  firstChild: FakeElement | null = null
  childNodes: FakeElement[] = []
  breaks: { remove: () => void }[] = []
  width = 0
  height = 0
  clientWidth = 640
  clientHeight = 240
  parentElement: FakeElement | null = null
  get parentNode() {
    return this.parentElement
  }
  appendChild(child: FakeElement) {
    child.parentElement = this
    this.firstChild ??= child
  }
  querySelectorAll() {
    return this.breaks
  }
  prepend(child: FakeElement) {
    this.firstChild = child
  }
  replaceChildren(...children: FakeElement[]) {
    this.firstChild = children[0] ?? null
    for (const child of children) child.parentElement = this
  }
  removeChild(child: FakeElement) {
    child.parentElement = null
  }
  contains(other: unknown) {
    return other === this || (other as FakeElement).parentElement === this
  }
  hasAttribute() {
    return false
  }
  setAttribute() {}
  removeAttribute() {}
  focus() {}
  select() {}
  setSelectionRange() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 640, bottom: 240, width: 640, height: 240 }
  }
  getContext() {
    const own: Record<string | symbol, unknown> = {
      measureText: () => ({ width: 8, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 4 }),
      fillRect: (x: number, y: number, width: number, height: number) => {
        for (let row = Math.floor(y / ROW); row * ROW < y + height; row++) {
          const left = this.marks
            .get(row)
            ?.filter((at) => at.x < x || at.x >= x + width || at.y < y || at.y >= y + height)
          if (left) this.marks.set(row, left)
        }
        mark(x, y, `${width}x${height} ${own.fillStyle}`)
      },
      fillText: (text: string, x: number, y: number) => mark(x, y, `${text} ${own.fillStyle}`),
    }
    const mark = (x: number, y: number, what: string) => {
      const row = Math.floor(y / ROW)
      const marks = this.marks.get(row)
      if (marks) marks.push({ x, y, what })
      else this.marks.set(row, [{ x, y, what }])
    }
    return new Proxy(own, { get: (_, name) => own[name] ?? (() => {}) })
  }
}

let page: FakeElement
let resized = () => {}
/** Who hears of what's put into an element or taken out. */
const watching = new Map<object, { el: FakeElement; heard: () => void }>()
const childrenChanged = () => {
  for (const { el, heard } of [...watching.values()]) if (el === page) heard()
}
const getComputedStyle = () => ({
  getPropertyValue: (name: string) =>
    name === '--text-small'
      ? '12px'
      : name === '--font-mono'
        ? 'mono'
        : name[0] === 'p'
          ? '0'
          : '#123456',
})
/** What's selected in the page. */
const selection = { type: 'None', collapse: mock((_node: unknown, _offset: number) => {}) }
const stubs = {
  ...clock,
  window: { ...clock, getComputedStyle, devicePixelRatio: 2 },
  document: Object.assign(new FakeElement(), {
    fonts: { ready: Promise.resolve() },
    documentElement: new FakeElement(),
    createElement: () => new FakeElement(),
    execCommand: (): boolean => true,
  }),
  getComputedStyle,
  ResizeObserver: class {
    constructor(callback: () => void) {
      resized = callback
    }
    observe() {}
    disconnect() {}
  },
  MutationObserver: class {
    constructor(private readonly heard: () => void) {}
    observe(el: FakeElement, { childList }: MutationObserverInit) {
      if (childList) watching.set(this, { el, heard: this.heard })
    }
    disconnect() {
      watching.delete(this)
    }
  },
  Range: class {
    selectNodeContents() {}
  },
  getSelection: () => selection,
  Highlight: class {},
  CSS: { highlights: new Map<string, object>() },
  WheelEvent: { DOM_DELTA_PIXEL: 0, DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2 },
}
const real = Object.fromEntries(
  Object.keys(stubs).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
)
const realNow = [performance.now, Date.now] as const

const wasm = join(import.meta.dirname, '../src/renderer/src/app/ghostty-vt.wasm')
mock.module(`${wasm}?url`, () => ({ default: pathToFileURL(wasm).href }))

function restore() {
  for (const [name, own] of Object.entries(real)) {
    if (own) Object.defineProperty(globalThis, name, own)
    else delete (globalThis as Record<string, unknown>)[name]
  }
  performance.now = realNow[0]
  Date.now = realNow[1]
}
Object.assign(globalThis, { document: stubs.document, getComputedStyle: stubs.getComputedStyle })
const { mountTerminal, showMatch, terminalLines } = await import('../src/renderer/src/app/terminal')
restore()

/** Parts Ghostty keeps private. */
interface Parts {
  canvas: FakeElement
  textarea: FakeElement
  renderer: { render: (...args: unknown[]) => void }
  wasmTerm: { resize: (cols: number, rows: number) => void }
  viewportY: number
  scrollbarOpacity: number
  selectionManager: { selectionStart: object; selectionEnd: object }
}
type Mounted = ReturnType<typeof mountTerminal>
let terminal: Mounted
let parts: Parts
let draws = 0

beforeEach(async () => {
  Object.assign(globalThis, stubs)
  performance.now = () => now
  Date.now = () => now
  frames.clear()
  timers.clear()
  page = new FakeElement()
  terminal = mountTerminal(page as unknown as HTMLElement, { interactive: true, onResize() {} })
  parts = terminal.term as unknown as Parts
  // An observer tells the size it starts with.
  resized()
  const { render } = parts.renderer
  parts.renderer.render = (...args) => {
    draws++
    render.apply(parts.renderer, args)
  }
  for (let i = 0; i < 100; i++)
    terminal.write(`line ${i} \x1b]8;;http://a.b/\x07link\x1b]8;;\x07 http://c.d/\r\n`)
  await pass(3000)
})
afterEach(() => {
  terminal.dispose()
  restore()
})
afterAll(restore)

/** Frames drawn while `ms` go by. */
async function drawsIn(ms: number, options?: { covered: boolean }) {
  const before = draws
  await pass(ms, options)
  return draws - before
}

/** What's on the canvas, whatever order its rows were drawn in. */
const picture = () =>
  [...parts.canvas.marks.values()]
    .flat()
    .map(({ x, y, what }) => `${y} ${x} ${what}`)
    .sort((a, b) => (a < b ? -1 : 1))

/** The canvas shows all the terminal holds: drawing every row again changes nothing. */
function expectAllDrawn() {
  const shown = picture()
  const { renderer, wasmTerm, viewportY, scrollbarOpacity } = parts
  renderer.render(wasmTerm, true, viewportY, terminal.term, scrollbarOpacity)
  expect(shown).toEqual(picture())
}

/** Waits for one of the looks a terminal at rest takes, so that none comes by itself next. */
async function afterALook() {
  for (let i = 0; i < 100; i++) if ((await drawsIn(FRAME)) > 0) return
  throw new Error('It took no look')
}

/** A mouse event over the terminal's canvas, or one outside it, on its way up the page. */
function mouse(type: string, x: number, y: number, on = [parts.canvas, page, stubs.document]) {
  for (const target of on) {
    const event = new Event(type, { cancelable: true })
    const where = { clientX: x, clientY: y, offsetX: x, offsetY: y, button: 0, deltaMode: 0 }
    target.dispatchEvent(Object.assign(event, where, { deltaY: y }))
  }
}
const outside = (type: string, x: number, y: number) => mouse(type, x, y, [stubs.document])

test('a terminal rests once nothing changes, but for a look each second', async () => {
  expect(await drawsIn(10_000)).toBeLessThanOrEqual(10)
  terminal.term.selectAll()
  // Every frame for a while, as it always did, then none.
  expect(await drawsIn(480)).toBe(30)
  await pass(64)
  expect(await drawsIn(900)).toBe(0)
})

test('output is drawn once, all of it, in the next frame', async () => {
  await afterALook()
  terminal.write('more')
  expect(await drawsIn(FRAME)).toBe(1)
  expectAllDrawn()
  expect(await drawsIn(900)).toBe(0)
})

test('a line a second costs a draw or two a second', async () => {
  let drawn = 0
  for (let i = 0; i < 10; i++) {
    terminal.write(`${i}\r\n`)
    drawn += await drawsIn(1000)
  }
  expect(drawn).toBeGreaterThanOrEqual(10)
  expect(drawn).toBeLessThanOrEqual(20)
})

test('output that keeps coming is drawn as it comes, at most once a frame', async () => {
  for (let i = 0; i < 20; i++) {
    terminal.write(`${i}\r\n`)
    expect(await drawsIn(FRAME)).toBe(1)
    expect(await drawsIn(5 * FRAME)).toBe(0)
  }
  // Its scrollbar isn't showing: it's at the bottom.
  for (let i = 0; i < 20; i++) {
    for (const piece of ['\x1b[3', `${i % 8}mhal`, 'f\r\nand', ' half']) terminal.write(piece)
    expect(await drawsIn(FRAME)).toBe(1)
  }
  expectAllDrawn()
  expect(await drawsIn(900)).toBe(0)
})

test('a full-screen program that repaints in several writes is drawn whole', async () => {
  const repaints = [
    ['\x1b[?1049h', '\x1b[2J\x1b[H', '\x1b[7mtitle\x1b[0m', '\x1b[5;1Hbody', '\x1b[10;3H'],
    ['\x1b[?2026h\x1b[?25l', '\x1b[5;1H\x1b[Kother', '\x1b[H\x1b[2L', '\x1b[?25h\x1b[?2026l'],
    ['\x1b[3;8r\x1b[8;1H\r\n\n', '\x1b[r\x1b[2;2H\x1b[4', '1mred', '\x1b[0m\x1b[12;1H'],
    ['\x1b[?1049l', 'back at the prompt $ '],
  ]
  for (const between of [0, 1, 3]) {
    for (const writes of repaints) {
      for (const write of writes) {
        terminal.write(write)
        await pass(between * FRAME)
      }
      if (between === 0) await pass(FRAME)
      // Not a look: none is due this soon after a draw.
      expectAllDrawn()
    }
  }
})

test('output draws nothing away from what else keeps it drawing', async () => {
  terminal.term.selectAll()
  await pass(160)
  terminal.write('x')
  expect(await drawsIn(304)).toBe(19)
})

test('output while scrolled up goes back to the bottom, and is drawn', async () => {
  terminal.term.scrollLines(-20)
  await pass(4000)
  await afterALook()
  terminal.write('at the bottom')
  expect(await drawsIn(2 * FRAME)).toBeGreaterThanOrEqual(1)
  expect(terminal.term.getViewportY()).toBe(0)
  expectAllDrawn()
})

const find = (row: number, col = 0, length = 4) =>
  showMatch(terminal.term, terminalLines(terminal.term)[row], { row, col, length })
const CHANGES: Record<string, () => void | Promise<void>> = {
  output: () => terminal.write('x'),
  'a cursor that only moves': () => terminal.write('\x1b[3D'),
  'clearing it (⌘K)': () => terminal.term.clear(),
  'the wheel': () => mouse('wheel', 10, -200, [page]),
  'scrolling by lines': () => terminal.term.scrollLines(-3),
  'its scrollbar': () => mouse('mousedown', 632, 20, [page]),
  'Select All': () => terminal.term.selectAll(),
  'a match Find shows': () => find(3),
  'a match already in sight': () => find(98),
  'a double click': () => mouse('dblclick', 10, 20),
  'a new size': () => {
    page.clientHeight = 400
    resized()
  },
  'a drag': () => {
    mouse('mousedown', 10, 20)
    mouse('mousemove', 90, 60)
  },
  'a link under the pointer': () => mouse('mousemove', 8 * 9, 20),
  'an address under the pointer': () => mouse('mousemove', 8 * 20, 20),
}
for (const [name, change] of Object.entries(CHANGES)) {
  test(`it draws the next frame, then rests: ${name}`, async () => {
    await afterALook()
    await change()
    expect(await drawsIn(2 * FRAME)).toBeGreaterThanOrEqual(1)
    mouse('mouseup', 90, 60)
    await pass(4000)
    expect(await drawsIn(3000)).toBeLessThanOrEqual(3)
  })
}

test('what’s selected in it is the text printed, however it was selected', () => {
  const { term } = terminal
  terminal.write(`${'w'.repeat(term.cols + 5)}\r\n日本語 error`)
  term.selectAll()
  const all = term.getSelection().split('\n')
  expect(all[0]).toBe('line 0 link http://c.d/')
  expect(all.slice(100)).toEqual(['w'.repeat(term.cols + 5), '日本語 error'])
  find(101, 4, 5)
  expect(term.getSelection()).toBe('error')
  expect(term.getSelectionPosition()?.start.x).toBe(7)
  // The first row in sight, scrolled up.
  term.scrollToTop()
  mouse('dblclick', 8 * 9, 1)
  expect(term.getSelection()).toBe('link')
  expect(term.getSelectionPosition()?.start).toEqual({ x: 7, y: 0 })
})

test('it draws what a click outside deselects, and a link the pointer leaves', async () => {
  terminal.term.selectAll()
  await pass(600)
  await afterALook()
  outside('mousedown', 10, 900)
  outside('click', 10, 900)
  expect(terminal.term.hasSelection()).toBe(false)
  expect(await drawsIn(2 * FRAME)).toBeGreaterThanOrEqual(1)

  mouse('mousemove', 8 * 9, 20)
  await pass(600)
  await afterALook()
  mouse('mouseleave', 0, 900, [page])
  expect(await drawsIn(2 * FRAME)).toBeGreaterThanOrEqual(1)
})

test('it draws scrolling while its scrollbar shows, which fades by itself', async () => {
  terminal.term.scrollLines(-3)
  await pass(800)
  expect(await drawsIn(160)).toBe(0)
  terminal.term.scrollLines(-3)
  expect(await drawsIn(2 * FRAME)).toBe(2)
  await pass(1400)
  // The fade, a frame at a time, and nothing after.
  expect(await drawsIn(400)).toBeGreaterThan(10)
  expect(await drawsIn(3000)).toBeLessThanOrEqual(3)
})

test('a selection dragged past the edge keeps drawing as it scrolls', async () => {
  terminal.term.scrollToTop()
  await pass(4000)
  mouse('mousedown', 10, 20)
  mouse('mousemove', 90, 60)
  outside('mousemove', 90, 900)
  // Held still out there: only Ghostty's own timer moves it now.
  expect(await drawsIn(960)).toBeGreaterThanOrEqual(60)
  outside('mouseup', 90, 900)
})

/** Ctrl+C as `system` has it: what the program gets, and what's copied. */
function onSystem(system: 'windows' | 'linux' | 'mac') {
  const own = { ...platform }
  const pretend = (is: Partial<typeof platform>) =>
    mock.module('../src/shared/platform', () => ({ ...own, ...is }))
  pretend({
    IS_WINDOWS: system === 'windows',
    IS_LINUX: system === 'linux',
    IS_MAC: system === 'mac',
  })
  const typed: string[] = []
  const copied: string[] = []
  const heard = terminal.term.onData((data) => typed.push(data))
  const { execCommand } = stubs.document
  stubs.document.execCommand = () => {
    const event = new Event('copy', { cancelable: true })
    const clipboardData = { setData: (_: string, text: string) => copied.push(text) }
    return !page.dispatchEvent(Object.assign(event, { clipboardData }))
  }
  return {
    press(more: object = {}) {
      const event = new Event('keydown', { cancelable: true })
      const key = { key: 'c', code: 'KeyC', ctrlKey: true, shiftKey: false, altKey: false }
      page.dispatchEvent(Object.assign(event, key, { metaKey: false, repeat: false }, more))
      const now = { typed: typed.splice(0).join(''), copied: copied.splice(0) }
      return { ...now, handled: event.defaultPrevented }
    },
    done() {
      heard.dispose()
      stubs.document.execCommand = execCommand
      pretend({})
    },
  }
}
const selectRow = (row: number, from = 0, to = 6) => {
  parts.selectionManager.selectionStart = { col: from, absoluteRow: row }
  parts.selectionManager.selectionEnd = { col: to, absoluteRow: row }
}
const STOPS = { typed: '\x03', copied: [], handled: true }

test('on Windows, Ctrl+C copies selected text and lets go of it, then stops the program', () => {
  const keyboard = onSystem('windows')
  try {
    expect(keyboard.press()).toEqual(STOPS)
    selectRow(95)
    expect(keyboard.press()).toEqual({ typed: '', copied: ['line 95'], handled: true })
    expect(terminal.term.hasSelection()).toBe(false)
    // Held on, it's still that press.
    for (let i = 0; i < 5; i++) {
      expect(keyboard.press({ repeat: true })).toEqual({ typed: '', copied: [], handled: true })
    }
    expect(keyboard.press()).toEqual(STOPS)
    expect(keyboard.press({ repeat: true })).toEqual(STOPS)
  } finally {
    keyboard.done()
  }
})

test('on Windows, Ctrl+C is the program’s with a selection of blanks, or one out of sight', () => {
  const keyboard = onSystem('windows')
  try {
    selectRow(95, 40, 60)
    expect(keyboard.press()).toEqual(STOPS)
    // A click leaves one of nothing.
    selectRow(95, 2, 2)
    expect(keyboard.press()).toEqual(STOPS)
    selectRow(3)
    expect(terminal.term.hasSelection()).toBe(true)
    expect(keyboard.press()).toEqual(STOPS)
    // Scrolled to, it's in sight; output scrolls it away again.
    terminal.term.scrollToTop()
    expect(keyboard.press().copied).toEqual(['line 3'])
    selectRow(95)
    for (let i = 0; i < 40; i++) terminal.write(`more ${i}\r\n`)
    expect(keyboard.press()).toEqual(STOPS)
    // One a program cleared away is of nothing, however many lines.
    const top = terminal.term.getScrollbackLength()
    selectRow(top + 1)
    parts.selectionManager.selectionEnd = { col: 6, absoluteRow: top + 3 }
    terminal.write('\x1b[2J\x1b[H')
    expect(keyboard.press()).toEqual(STOPS)
  } finally {
    keyboard.done()
  }
})

test('elsewhere Ctrl+C is always the program’s, and Ctrl+Shift+C copies as it did', () => {
  for (const system of ['linux', 'mac', 'windows'] as const) {
    const keyboard = onSystem(system)
    try {
      selectRow(95)
      if (system !== 'windows') expect(keyboard.press()).toEqual(STOPS)
      expect(terminal.term.hasSelection()).toBe(true)
      if (system === 'mac') continue
      expect(keyboard.press({ shiftKey: true, key: 'C' }).copied).toEqual(['line 95'])
      expect(terminal.term.hasSelection()).toBe(true)
      expect(keyboard.press({ altKey: true }).copied).toEqual([])
    } finally {
      keyboard.done()
    }
  }
})

test('a change nothing told it of shows within a second', async () => {
  await afterALook()
  parts.selectionManager.selectionStart = { col: 0, absoluteRow: 95 }
  parts.selectionManager.selectionEnd = { col: 9, absoluteRow: 95 }
  expect(await drawsIn(1024)).toBe(1)
})

test('output in a covered window draws once frames come again', async () => {
  for (let i = 0; i < 50; i++) {
    terminal.write(`covered ${i}\r\n`)
    expect(await drawsIn(100, { covered: true })).toBe(0)
  }
  expect(await drawsIn(FRAME)).toBe(1)
  expectAllDrawn()
  expect(await drawsIn(900)).toBe(0)
})

test('paused, it draws nothing; resumed, it draws right away', async () => {
  const host = page as unknown as { terminalRendering: boolean }
  // Resting isn't paused.
  expect(host.terminalRendering).toBe(true)
  terminal.pause()
  expect(host.terminalRendering).toBe(false)
  terminal.write('x')
  terminal.term.selectAll()
  expect(await drawsIn(5000)).toBe(0)
  expect(frames.size + timers.size).toBe(0)
  const before = draws
  terminal.resume()
  expect(draws).toBe(before + 1)
  expectAllDrawn()
  expect(host.terminalRendering).toBe(true)
  await pass(1000)
  expect(await drawsIn(5000)).toBeLessThanOrEqual(5)
})

for (const state of ['awake', 'at rest']) {
  test(`disposed ${state}, it leaves nothing behind`, async () => {
    if (state === 'awake') terminal.term.selectAll()
    terminal.dispose()
    expect(frames.size + timers.size).toBe(0)
    expect(await drawsIn(2000)).toBe(0)
  })
}

test('a terminal that can’t take a new size asks to be made again, once', async () => {
  terminal.dispose()
  const onBroken = mock(() => {})
  const options = { interactive: true, onResize() {}, onBroken }
  terminal = mountTerminal(page as unknown as HTMLElement, options)
  parts = terminal.term as unknown as Parts
  let asked = 0
  parts.wasmTerm.resize = () => {
    asked++
    throw new WebAssembly.RuntimeError('unreachable')
  }
  // Dragged: the element's size changes many times before the view has made another.
  for (let width = 632; width > 400; width -= 8) {
    page.clientWidth = width
    resized()
    await pass(FRAME)
    // Main sends more meanwhile: the next terminal draws it.
    terminal.write('x')
  }
  await pass(1000)
  expect(asked).toBe(1)
  expect(onBroken).toHaveBeenCalledTimes(1)
  expect(await drawsIn(5000)).toBe(0)
})

const ON = '\x1b[?2004h'
const START = '\x1b[200~'
const END = '\x1b[201~'

/** What the program gets for a paste of `text`; the page's own handling of it must be off. */
function pasted(text: string, term = terminal, host = page) {
  const typed: string[] = []
  const heard = term.term.onData((data) => typed.push(data))
  const event = new Event('paste', { cancelable: true })
  const clipboardData = { getData: (type: string) => (/^text(\/plain)?$/.test(type) ? text : '') }
  host.dispatchEvent(Object.assign(event, { clipboardData }))
  heard.dispose()
  expect(event.defaultPrevented).toBe(true)
  return typed
}

test('a paste goes between the marks a program asked for, once, its lines ending as Return does', () => {
  terminal.write(ON)
  expect(pasted('one\ntwo\r\nthree\r')).toEqual([`${START}one\rtwo\rthree\r${END}`])
  expect(pasted('\tä 👋🏽\n\n')).toEqual([`${START}\tä 👋🏽\r\r${END}`])
  // It no longer wants them.
  terminal.write('\x1b[?2004l')
  expect(pasted('one\ntwo')).toEqual(['one\ntwo'])
})

test('a program that asked for no marks gets the paste as it is', () => {
  const text = `one\ntwo\r\n\x03${END}\x1b[31mred`
  expect(pasted(text)).toEqual([text])
  expect(pasted('')).toEqual([])
})

test('nothing in a paste ends it early', () => {
  terminal.write(ON)
  for (const [text, left] of [
    [`a${END}\nb`, 'a\rb'],
    [`a\x1b[20${END}1~\nb`, 'a[201~\rb'],
    ['a\x9b201~b', 'a201~b'],
    // The keys a terminal acts on itself: ⌃C, ⌃D, ⌃Z, ⌃\\, ⌃U, and Backspace.
    ['a\x03\x04\x1a\x1c\x15\x7f\x00b', 'ab'],
  ] as const) {
    expect(pasted(text)).toEqual([`${START}${left}${END}`])
  }
  expect(pasted(`\x03${END}`)).toEqual([])
})

test('a paste into the dev server’s output, or a closed terminal, goes nowhere', () => {
  const host = new FakeElement()
  const logs = mountTerminal(host as unknown as HTMLElement, { interactive: false, onResize() {} })
  logs.write(ON)
  expect(pasted('one\ntwo', logs, host)).toEqual([])
  logs.dispose()
  const after = new Event('paste', { cancelable: true })
  host.dispatchEvent(after)
  expect(after.defaultPrevented).toBe(false)
})

/** What `system`'s terminal types for a key, or for text put in by something else. */
function typing(system: 'windows' | 'linux' | 'mac') {
  const keyboard = onSystem(system)
  const typed: string[] = []
  const heard = terminal.term.onData((data) => typed.push(data))
  return {
    ...keyboard,
    /** `mods`: a for Alt, c for Ctrl, s for Shift, m for ⌘. Each write to the shell apart. */
    key(key: string, code: string, mods = 'a', more: object = {}) {
      const held = { altKey: mods.includes('a'), ctrlKey: mods.includes('c') }
      const also = { shiftKey: mods.includes('s'), metaKey: mods.includes('m') }
      const { handled } = keyboard.press({ key, code, ...held, ...also, ...more })
      return { typed: typed.splice(0), handled }
    },
    text(data: string | null, more: object = {}) {
      const event = new Event('beforeinput', { cancelable: true })
      const input = { data, inputType: 'insertText', isComposing: false }
      page.dispatchEvent(Object.assign(event, input, more))
      return typed.splice(0)
    },
    composed(data: string) {
      page.dispatchEvent(new Event('compositionstart'))
      page.dispatchEvent(Object.assign(new Event('compositionend'), { data }))
      return typed.splice(0)
    },
    done() {
      heard.dispose()
      keyboard.done()
    },
  }
}
const nothing = (handled = true) => ({ typed: [], handled })
const types = (...typed: string[]) => ({ typed, handled: true })

test('on a Mac, a letter made with Option is typed once, as it is', () => {
  const keyboard = typing('mac')
  try {
    for (const letter of 'ąćęłńóśżźĄŁ€–…∫') {
      expect(keyboard.key(letter, 'KeyL')).toEqual(types(letter))
    }
    expect(keyboard.key('Ł', 'KeyL', 'as')).toEqual(types('Ł'))
    expect(keyboard.key('ł', 'KeyL', 'a', { repeat: true })).toEqual(types('ł'))
    // As it was: signs, keys that only move or delete, ⌥Space and a dead key.
    expect(keyboard.key('@', 'KeyL')).toEqual(types('@'))
    expect(keyboard.key('\\', 'Digit7', 'as')).toEqual(types('\\'))
    expect(keyboard.key('ArrowLeft', 'ArrowLeft')).toEqual(types('\x1b[1;3D'))
    expect(keyboard.key('Backspace', 'Backspace')).toEqual(types('\x1b\x7f'))
    expect(keyboard.key('Enter', 'Enter')).toEqual(types('\x1b\r'))
    expect(keyboard.key('\xa0', 'Space')).toEqual(nothing())
    expect(keyboard.key('Dead', 'KeyE')).toEqual(nothing())
    // The menu's, or an input method's, whose text comes by itself.
    expect(keyboard.key('ł', 'KeyL', 'am')).toEqual(nothing(false))
    expect(keyboard.key('ł', 'KeyL', 'a', { keyCode: 229 })).toEqual(nothing(false))
    expect(keyboard.key('ł', 'KeyL', 'a', { isComposing: true })).toEqual(nothing(false))
  } finally {
    keyboard.done()
  }
})

test('on Linux and Windows, a key with Alt reaches the shell as Alt and the key, in one piece', () => {
  for (const system of ['linux', 'windows'] as const) {
    const keyboard = typing(system)
    try {
      for (const [key, code, mods] of [
        ['b', 'KeyB', 'a'],
        ['.', 'Period', 'a'],
        ['1', 'Digit1', 'a'],
        ['B', 'KeyB', 'as'],
        ['>', 'Period', 'as'],
        ['и', 'KeyB', 'a'],
      ] as const) {
        expect(keyboard.key(key, code, mods)).toEqual(types(`\x1b${key}`))
      }
      expect(keyboard.key('b', 'KeyB', 'a', { repeat: true })).toEqual(types('\x1bb'))
      expect(keyboard.key('b', 'KeyB', 'a', { keyCode: 229 })).toEqual(nothing(false))
      // AltGr's signs, whichever way they come, and Alt with a key that types nothing.
      expect(keyboard.key('@', 'KeyQ', '')).toEqual(types('@'))
      expect(keyboard.key('@', 'KeyQ', 'ac')).toEqual(types('@'))
      expect(keyboard.key('Backspace', 'Backspace')).toEqual(types('\x1b\x7f'))
      expect(keyboard.key('ArrowLeft', 'ArrowLeft')).toEqual(types('\x1b[1;3D'))
      // On Windows, Alt and digits there are a character by its number.
      const digit = system === 'windows' ? '2' : '\x1b2'
      expect(keyboard.key('2', 'Numpad2')).toEqual(types(digit))
    } finally {
      keyboard.done()
    }
  }
})

test('on Windows, a letter after a dead key is typed once', () => {
  const keyboard = typing('windows')
  try {
    // ´ then x: a keydown for the x, then both characters, of which the page drops the first.
    expect(keyboard.key('Dead', 'Equal', '')).toEqual(nothing())
    expect(keyboard.key('x', 'KeyX', '')).toEqual(types('x'))
    expect(keyboard.text('x')).toEqual([])
  } finally {
    keyboard.done()
  }
})

test('an emoji from the picker and dictated words are typed once, composed text as it ends', () => {
  for (const system of ['mac', 'linux'] as const) {
    const keyboard = typing(system)
    try {
      expect(keyboard.text('👩‍👩‍👧')).toEqual(['👩‍👩‍👧'])
      expect(keyboard.text('two words')).toEqual(['two words'])
      expect(keyboard.text(null)).toEqual([])
      expect(keyboard.text('日', { inputType: 'insertCompositionText' })).toEqual([])
      expect(keyboard.text('日', { isComposing: true })).toEqual([])
      expect(keyboard.text('x', { inputType: 'insertFromPaste' })).toEqual([])
      expect(keyboard.composed('日本')).toEqual(['日本'])
    } finally {
      keyboard.done()
    }
  }
  // Closed, it takes no more.
  const typed = mock(() => {})
  terminal.term.input = typed
  terminal.dispose()
  const late = { data: '😀', inputType: 'insertText', isComposing: false }
  page.dispatchEvent(Object.assign(new Event('beforeinput'), late))
  page.dispatchEvent(Object.assign(new Event('compositionend'), { data: '日本' }))
  expect(typed).not.toHaveBeenCalled()
})

test('text no key typed never runs a line: it goes in as a paste does, or on one line', () => {
  for (const system of ['mac', 'linux'] as const) {
    const keyboard = typing(system)
    try {
      for (const put of [keyboard.text, keyboard.composed]) {
        terminal.write('\x1b[?2004l')
        expect(put('ls\nrm x\r\ny\r')).toEqual(['ls rm x y '])
        expect(put('\n')).toEqual([' '])
        terminal.write(ON)
        expect(put('ls\nrm x\r\n')).toEqual([`${START}ls\rrm x\r${END}`])
        // Without a line break it's typed, marks or not.
        expect(put('日本 ł')).toEqual(['日本 ł'])
      }
    } finally {
      keyboard.done()
    }
  }
})

test('control characters in text no key typed never reach the shell as keys', () => {
  for (const system of ['mac', 'linux'] as const) {
    const keyboard = typing(system)
    try {
      for (const put of [keyboard.text, keyboard.composed]) {
        for (const marks of ['\x1b[?2004l', ON]) {
          terminal.write(marks)
          expect(put('a\x1b[Ab\x03\x04\x15\x7f\x00\x9bc\td')).toEqual(['a[Abc d'])
          expect(put('\x03\x1b')).toEqual([])
        }
        expect(put(`a${END}\x1b\nb\x03`)).toEqual([`${START}a\rb${END}`])
      }
    } finally {
      keyboard.done()
    }
  }
})

test('a word being composed is shown at the cursor, and the canvas is as it was after it', async () => {
  const { canvas } = parts
  const { highlights } = stubs.CSS
  const placed = () => [canvas.style.display, canvas.style.marginRight, canvas.style.marginBottom]
  // Row 4, column 11, in cells of 8 by ROW: the canvas, 640 by 240, leaves the rest to the word.
  terminal.write('\x1b[4;11H')
  page.dispatchEvent(new Event('compositionstart'))
  const { width, height } = terminal.term.renderer?.getMetrics() ?? { width: 0, height: 0 }
  const at = (x: number, y: number) => [
    'inline-block',
    `${x * width - 640}px`,
    `${(y + 1) * height - 240}px`,
  ]
  expect(placed()).toEqual(at(10, 3))
  // The cursor moves on under it; and the word went in before the canvas.
  terminal.write('\x1b[2;1H')
  page.firstChild = new FakeElement()
  page.dispatchEvent(new Event('input'))
  expect(placed()).toEqual(at(0, 1))
  expect(page.firstChild === canvas).toBe(true)
  expect(highlights.size).toBe(1)

  page.dispatchEvent(Object.assign(new Event('compositionend'), { data: '日本' }))
  expect([canvas.style.display, canvas.style.margin, page.style.font]).toEqual(['block', '', ''])
  expect(highlights.size).toBe(0)
  // Scrolled up, it comes back down to it. Output moves the cursor: the word is there in the next
  // frame. The grid changes: at once.
  terminal.term.scrollLines(-5)
  page.dispatchEvent(new Event('compositionstart'))
  expect(parts.viewportY).toBe(0)
  await pass(1000)
  terminal.write('\x1b[6;3H')
  await pass(20)
  expect(placed()).toEqual(at(2, 5))
  canvas.clientHeight = 5 * height
  terminal.term.resize(terminal.term.cols, 5)
  // That puts the cursor in the top left corner.
  expect(placed()).toEqual(['inline-block', '-640px', `${-4 * height}px`])
  page.dispatchEvent(Object.assign(new Event('compositionend'), { data: '' }))
  // Any other change is none of its business.
  page.dispatchEvent(new Event('input'))
  expect(canvas.style.display).toBe('block')
  // Given up, the word leaves a line break.
  const remove = mock(() => {})
  page.breaks = [{ remove }]
  page.dispatchEvent(Object.assign(new Event('compositionend'), { data: '' }))
  expect(remove).toHaveBeenCalledTimes(1)
  page.breaks = []
  // Closed with a word half made, and made again: the new canvas goes before the word.
  page.dispatchEvent(new Event('compositionstart'))
  terminal.dispose()
  expect(highlights.size).toBe(0)
  const word = new FakeElement()
  page.firstChild = word
  terminal = mountTerminal(page as unknown as HTMLElement, { interactive: true, onResize() {} })
  expect(page.firstChild === word).toBe(false)
})

test('another program that sets the terminal’s text leaves it as it was, and types nothing', () => {
  const { canvas, textarea } = parts
  const typed = mock(() => {})
  terminal.term.onData(typed)
  const replaceChildren = mock(page.replaceChildren.bind(page))
  page.replaceChildren = replaceChildren
  for (const text of ['rm -r x\n', 'rm -r x\ny\n']) {
    // All that's in it goes, for the text.
    for (const part of [canvas, textarea]) part.parentElement = null
    page.firstChild = Object.assign(new FakeElement(), { textContent: text, parentElement: page })
    childrenChanged()
    expect([canvas.parentNode, textarea.parentNode]).toEqual([page, page])
    expect(page.firstChild === canvas).toBe(true)
  }
  expect(replaceChildren.mock.calls).toEqual([
    [canvas, textarea],
    [canvas, textarea],
  ])
  // Its own change is no news, nor is a word being composed, which is there beside them.
  childrenChanged()
  expect(replaceChildren).toHaveBeenCalledTimes(2)
  expect(typed).not.toHaveBeenCalled()
  // Closed, it stays away: another may be drawn there.
  terminal.dispose()
  childrenChanged()
  expect(replaceChildren).toHaveBeenCalledTimes(2)
  expect(watching.size).toBe(0)
})

// Edit → Select All selects the canvas in the page: a word composed then took its place, which
// ended Gui's window.
test('a word composed after Select All goes after the canvas, not in its place', () => {
  page.childNodes = [parts.canvas, new FakeElement()]
  // A caret alone stays where it is, as does what's selected while a word is composed.
  selection.type = 'Caret'
  page.dispatchEvent(new Event('compositionstart'))
  selection.type = 'Range'
  page.dispatchEvent(new Event('input'))
  page.dispatchEvent(Object.assign(new Event('compositionend'), { data: '日本' }))
  expect(selection.collapse).not.toHaveBeenCalled()

  page.dispatchEvent(new Event('compositionstart'))
  expect(selection.collapse.mock.calls).toEqual([[page, 2]])
  selection.type = 'None'
})
