import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { app, type Input, Menu } from 'electron'
import { StuckKeys } from '../src/main/stuck-keys'
import { IS_MAC } from '../src/shared/platform'
import { QUIT, wayOut } from '../src/shared/shortcuts'

/** Between the looks at the page */
const WAIT = 10
/** A second, at that pace */
const SECOND = WAIT * 4

// Time passes only as `pass` has it, as in stuck-page.test.ts.
let clock = 0
const realNow = performance.now
const ran: string[] = []
let off: string | null = null
beforeEach(() => {
  jest.useFakeTimers()
  clock = 0
  performance.now = () => clock
  ran.length = 0
  off = null
  const item = (accelerator: string) => ({
    accelerator,
    get enabled() {
      return off !== accelerator
    },
    click: () => ran.push(accelerator),
  })
  const items = [
    // As on a Mac, where the system runs it: clicked from code it does nothing.
    { submenu: { items: [{ role: 'quit', enabled: true, click: () => undefined }] } },
    { submenu: { items: ['R', '.', 'T', 'W'].map((name) => item(`CmdOrCtrl+${name}`)) } },
    { submenu: { items: [item('CmdOrCtrl+2'), item('Ctrl+Tab'), item('CmdOrCtrl+B')] } },
  ]
  Object.assign(app, { quit: () => ran.push('CmdOrCtrl+Q') })
  Object.assign(Menu, { getApplicationMenu: () => ({ items }) })
})
afterEach(() => {
  jest.useRealTimers()
  performance.now = realNow
  Reflect.deleteProperty(Menu, 'getApplicationMenu')
  Reflect.deleteProperty(app, 'quit')
})

/** The key that types it on a US keyboard */
function codeOf(name: string) {
  if (/^[a-z]$/i.test(name)) return `Key${name.toUpperCase()}`
  if (/^\d$/.test(name)) return `Digit${name}`
  return { '.': 'Period', '/': 'Slash' }[name] ?? name
}

function key(name: string, more: Partial<Input> = {}): Input {
  const input = { type: 'keyDown', key: name, isAutoRepeat: false, isComposing: false }
  const held = { shift: false, control: !IS_MAC, alt: false, meta: IS_MAC }
  return { ...input, ...held, code: codeOf(name), location: 0, modifiers: [], ...more } as Input
}

/** A page that computes at `rate` of a core, and answers what it was asked only when told to. */
function page({ rate = 1 } = {}) {
  const state = {
    rate,
    pid: 7,
    used: 100 as number | undefined,
    loading: false,
    devTools: false,
    destroyed: false,
    gone: false,
    asked: 0,
    /** Times what it computed was looked up */
    looked: 0,
    ignored: false,
    /** In an embedded page, the one with the keyboard */
    focused: null as object | null,
    waiting: [] as (() => void)[],
  }
  const wc = {
    getOSProcessId: () => state.pid,
    isDestroyed: () => state.destroyed,
    isDevToolsOpened: () => state.devTools,
    isLoading: () => {
      if (state.destroyed) throw new Error('Object has been destroyed')
      return state.loading
    },
    setIgnoreMenuShortcuts: (ignored: boolean) => {
      state.ignored = ignored
    },
    get focusedFrame() {
      return state.focused
    },
    mainFrame: {
      executeJavaScript: () => {
        state.asked++
        // Round and round without a wait between, Gui would never do anything else again.
        if (state.asked > 1000) process.exit(3)
        if (state.gone) return Promise.reject(new Error('Render frame was disposed'))
        return new Promise<void>((resolve) => state.waiting.push(resolve))
      },
    },
  } as unknown as ConstructorParameters<typeof StuckKeys>[0]
  const keys = new StuckKeys(
    wc,
    () => {
      state.looked++
      return state.used
    },
    WAIT,
  )
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at++) {
      clock++
      // A wait here stands for a quarter of a second, but what was used is read by the clock.
      if (state.used !== undefined) state.used += state.rate / 1000
      jest.advanceTimersByTime(1)
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    }
  }
  const answer = () => {
    for (const resolve of state.waiting.splice(0)) resolve()
  }
  return { state, keys, pass, answer, wc }
}

test('pressed again in a page that computes on without a word, Gui’s keys work', async () => {
  const { keys, pass } = page()
  expect(keys.takes(key('r'))).toBe(false)
  await pass(SECOND)
  // A second of silence may be a page's own work.
  expect(keys.takes(key('r'))).toBe(false)
  await pass(SECOND)
  expect(ran).toEqual([])
  for (const name of ['r', 't', 'w', '2']) expect(keys.takes(key(name))).toBe(true)
  expect(keys.takes(key('Tab', { control: true, meta: false }))).toBe(true)
  await pass(1)
  expect(ran).toEqual(['CmdOrCtrl+R', 'CmdOrCtrl+T', 'CmdOrCtrl+W', 'CmdOrCtrl+2', 'Ctrl+Tab'])
})

test('Quit, which the menu leaves to the system, works too, and a wait held up forgets nothing', async () => {
  const { keys, pass } = page()
  keys.takes(key('.'))
  await pass(SECOND + WAIT)
  clock += WAIT * 20
  await pass(SECOND)
  const quit = QUIT !== null
  expect(keys.takes(key('q'))).toBe(quit)
  await pass(1)
  expect(ran).toEqual(quit ? ['CmdOrCtrl+Q'] : [])
})

test('nothing runs without a key, however long the page is stuck', async () => {
  const { keys, pass, state } = page()
  keys.takes(key('w'))
  await pass(SECOND * 60)
  expect([ran, state.ignored]).toEqual([[], false])
})

test('a page that answers keeps its keys, and is asked once at a time', async () => {
  const { keys, pass, answer, state } = page()
  for (let press = 0; press < 20; press++) {
    expect(keys.takes(key('r'))).toBe(false)
    expect(keys.takes(key('t'))).toBe(false)
    // Busy for 700 ms of every second.
    await pass(SECOND * 0.7)
    answer()
    await pass(SECOND * 0.3)
  }
  expect([ran, state.ignored, state.asked]).toEqual([[], false, 20])
})

test('a page on an alert or waiting for a server computes nothing, and keeps them', async () => {
  const { keys, pass, state } = page({ rate: 0.02 })
  keys.takes(key('.'))
  await pass(SECOND * 30)
  expect(keys.takes(key('r'))).toBe(false)
  // Two seconds of work, and then the alert.
  state.rate = 1
  await pass(SECOND * 2)
  state.rate = 0
  await pass(WAIT * 2)
  expect(keys.takes(key('r'))).toBe(false)
})

test('a page on its way in has longer', async () => {
  const { keys, pass, state } = page()
  state.loading = true
  keys.takes(key('.'))
  await pass(SECOND * 8)
  expect(keys.takes(key('r'))).toBe(false)
  await pass(SECOND * 2)
  expect(keys.takes(key('r'))).toBe(true)
})

test('time Gui or the machine stood still doesn’t count', async () => {
  const { keys, pass, state } = page({ rate: 0 })
  keys.takes(key('.'))
  await pass(WAIT * 1.5)
  for (let nap = 0; nap < 40; nap++) {
    clock += WAIT * 20
    state.used = (state.used ?? 0) + 1
    await pass(WAIT)
    expect(keys.takes(key('r'))).toBe(false)
  }
})

for (const [what, change] of [
  ['with its DevTools open', { devTools: true }],
  ['in another process', { pid: 8 }],
  ['whose computing can’t be read', { used: undefined }],
] as const) {
  test(`a page ${what} is left alone`, async () => {
    const { keys, pass, state } = page()
    keys.takes(key('.'))
    await pass(SECOND * 3)
    Object.assign(state, change)
    await pass(WAIT * 2)
    expect(keys.takes(key('r'))).toBe(false)
  })
}

test('other keys are the page’s: typed, composed, held down, let go, or the app’s own', async () => {
  const { keys, pass } = page()
  keys.takes(key('.'))
  await pass(SECOND * 3)
  const plain = { control: false, meta: false }
  for (const other of [
    key('r', plain),
    key('r', { isComposing: true }),
    key('r', { isAutoRepeat: true }),
    key('r', { type: 'keyUp' }),
    key('r', { alt: true }),
    key('b'),
    key('k'),
    key('Escape', plain),
  ])
    expect(keys.takes(other)).toBe(false)
  // And one whose menu item is off.
  off = 'CmdOrCtrl+R'
  expect(keys.takes(key('r'))).toBe(false)
})

test('a page that hears its keys keeps them, however long it takes to answer', async () => {
  const { keys, pass, answer, state } = page()
  // Its work is split up, so each key arrives at once; the answer comes after all of it.
  for (let press = 0; press < 10; press++) {
    expect(keys.takes(key('t'))).toBe(false)
    await pass(1)
    keys.heard()
    await pass(SECOND * 3)
  }
  expect(ran).toEqual([])
  // One question at a time, each looked after every quarter of a second
  expect(state.looked).toBeLessThan(200)
  // And the next one that doesn't arrive counts from when it was pressed.
  expect(keys.takes(key('t'))).toBe(false)
  await pass(SECOND)
  expect(keys.takes(key('t'))).toBe(false)
  await pass(SECOND)
  expect(keys.takes(key('t'))).toBe(true)
  // The same once one was taken.
  keys.heard()
  await pass(SECOND * 3)
  expect(keys.takes(key('t'))).toBe(false)
  answer()
})

test('a page that can’t say that its keys arrive is left alone, until the next one', async () => {
  const { keys, pass } = page()
  keys.takes(key('.'))
  await pass(SECOND * 3)
  keys.deafen()
  expect(keys.takes(key('r'))).toBe(false)
  keys.over()
  keys.takes(key('.'))
  await pass(SECOND * 2)
  expect(keys.takes(key('r'))).toBe(true)
})

test('an embedded page’s keys are its own', async () => {
  const { keys, pass, state, wc } = page()
  keys.takes(key('.'))
  await pass(SECOND * 3)
  state.focused = {}
  expect(keys.takes(key('r'))).toBe(false)
  state.focused = wc.mainFrame
  expect(keys.takes(key('r'))).toBe(true)
})

test('with the page asked for on its way, the keys still get the user out of the stuck one', async () => {
  const { keys, pass, state } = page()
  keys.takes(key('.'))
  await pass(SECOND * 2)
  expect(keys.takes(key('r'))).toBe(true)
  state.loading = true
  await pass(SECOND)
  for (const name of ['t', 'w', '2']) expect(keys.takes(key(name))).toBe(true)
})

test('what the page hands on late doesn’t run a second time, and its keys work again after', async () => {
  const { keys, pass, answer, state } = page()
  keys.takes(key('t'))
  await pass(SECOND * 2)
  expect(state.ignored).toBe(false)
  keys.takes(key('t'))
  expect(state.ignored).toBe(true)
  await pass(SECOND * 5)
  // Free again: asked once more, so what it was given before is behind it.
  answer()
  await pass(WAIT * 2)
  expect(state.ignored).toBe(true)
  answer()
  await pass(WAIT - 2)
  expect(state.ignored).toBe(true)
  await pass(3)
  expect(state.ignored).toBe(false)
  expect(ran).toEqual(['CmdOrCtrl+T'])
  expect(keys.takes(key('t'))).toBe(false)
})

test('woken, and then busy in turns without an answer, its keys work again', async () => {
  const { keys, pass, state } = page()
  // One of the user's, a page's own, the agent's, and one held down
  keys.takes(key('t'))
  keys.takes(key('c'))
  keys.takes(key('r'), false)
  keys.takes(key('t', { isAutoRepeat: true }))
  // No page says that these arrive.
  keys.takes(key('x', { control: false, meta: false }))
  keys.takes(key('t', { type: 'keyUp' }))
  await pass(SECOND * 2)
  expect(keys.takes(key('t'))).toBe(true)
  // Those it had before come first, and mustn't run again however slowly it gets round to them.
  for (let old = 0; old < 4; old++) {
    keys.heard()
    await pass(SECOND)
    expect(state.ignored).toBe(true)
  }
  expect(keys.takes(key('t'))).toBe(false)
  keys.heard()
  // What's handed on may be a moment behind.
  await pass(WAIT - 2)
  expect(state.ignored).toBe(true)
  await pass(3)
  expect(state.ignored).toBe(false)
  for (let press = 0; press < 4; press++) {
    expect(keys.takes(key('t'))).toBe(false)
    keys.heard()
    await pass(SECOND)
    expect(state.ignored).toBe(false)
  }
})

test('keys that never arrive don’t keep the next ones from it for good', async () => {
  const { keys, pass, answer, state } = page()
  const wake = async () => {
    await pass(SECOND * 2)
    expect(keys.takes(key('t'))).toBe(true)
  }
  // An embedded page had these.
  for (let press = 0; press < 30; press++) keys.takes(key('c'))
  keys.takes(key('t'))
  await wake()
  answer()
  await pass(WAIT * 2)
  answer()
  await pass(WAIT * 2)
  expect(state.ignored).toBe(false)
  // Stuck again, with one key before it
  keys.takes(key('t'))
  await wake()
  keys.heard()
  expect(keys.takes(key('t'))).toBe(false)
  keys.heard()
  await pass(WAIT + 1)
  expect(state.ignored).toBe(false)
})

test('a key that arrives after the page it was for doesn’t count for the next one', async () => {
  const { keys, pass, state } = page()
  keys.takes(key('t'))
  keys.over()
  keys.heard()
  keys.takes(key('t'))
  await pass(SECOND * 2)
  expect(keys.takes(key('t'))).toBe(true)
  // The one from before the taken one; it hasn't handed it on yet.
  keys.heard()
  await pass(SECOND)
  expect(state.ignored).toBe(true)
})

test('the agent’s keys aren’t taken', async () => {
  const { keys, pass } = page()
  keys.takes(key('.'))
  await pass(SECOND * 2)
  expect(keys.takes(key('t'), false)).toBe(false)
  expect(keys.takes(key('t'))).toBe(true)
})

test('free for a moment and stuck again, it still hands nothing on', async () => {
  const { keys, pass, answer, state } = page()
  keys.takes(key('.'))
  await pass(SECOND * 2)
  keys.takes(key('t'))
  answer()
  await pass(SECOND * 20)
  expect(state.ignored).toBe(true)
  expect(keys.takes(key('t'))).toBe(false)
  await pass(SECOND * 2)
  expect(keys.takes(key('t'))).toBe(true)
  answer()
  await pass(WAIT + 1)
  answer()
  await pass(WAIT * 2)
  expect(state.ignored).toBe(false)
})

test('the page after it hears the menu’s keys', async () => {
  const { keys, pass, answer, state } = page()
  keys.takes(key('.'))
  await pass(SECOND * 2)
  keys.takes(key('r'))
  keys.over()
  await pass(WAIT + 1)
  answer()
  await pass(WAIT + 1)
  expect(state.ignored).toBe(false)
  expect(keys.takes(key('r'))).toBe(false)
})

test('a page that crashes after a taken key is asked twice more at most', async () => {
  // Before Gui is told of the crash, and after
  for (const told of [false, true]) {
    const { keys, pass, answer, state } = page()
    keys.takes(key('.'))
    await pass(SECOND * 2)
    keys.takes(key('t'))
    const before = state.asked
    state.gone = true
    if (told) keys.over()
    answer()
    await pass(SECOND * 60)
    expect(state.asked - before).toBeLessThanOrEqual(2)
    expect(state.ignored).toBe(false)
  }
})

test('closed after a taken key, it’s left alone', async () => {
  const { keys, pass, answer, state } = page()
  keys.takes(key('.'))
  await pass(SECOND * 2)
  keys.takes(key('w'))
  const before = state.asked
  state.destroyed = true
  answer()
  await pass(SECOND * 60)
  expect(state.asked).toBe(before)
})

test('which keys get the user out', () => {
  const press = (name: string, more: object = {}) =>
    wayOut({
      key: name,
      code: codeOf(name),
      metaKey: IS_MAC,
      ctrlKey: !IS_MAC,
      altKey: false,
      shiftKey: false,
      ...more,
    })
  expect(press('q')).toBe(QUIT)
  expect(press('9')).toBe('CmdOrCtrl+9')
  expect(press('.')).toBe('CmdOrCtrl+.')
  expect(press('R', { shiftKey: true })).toBe('Shift+CmdOrCtrl+R')
  for (const other of ['z', 'c', 'v', 'k', 'f', 's', 'b', '/', 'Enter', 'Backspace'])
    expect(press(other)).toBe(null)
})

test('the keys are the keyboard’s own, whatever they type on it', () => {
  const press = (name: string, code: string, more: object = {}) =>
    wayOut({
      key: name,
      code,
      metaKey: IS_MAC,
      ctrlKey: !IS_MAC,
      altKey: false,
      shiftKey: false,
      ...more,
    })
  const shiftKey = true
  // Cyrillic, and a French keyboard's digits
  expect(press('к', 'KeyR')).toBe('CmdOrCtrl+R')
  expect(press('К', 'KeyR', { shiftKey })).toBe('Shift+CmdOrCtrl+R')
  expect(press('ю', 'Period')).toBe('CmdOrCtrl+.')
  expect(press('Х', 'BracketLeft', { shiftKey })).toBe('Shift+CmdOrCtrl+[')
  expect(press('&', 'Digit1')).toBe('CmdOrCtrl+1')
  expect(press('ç', 'Digit9')).toBe('CmdOrCtrl+9')
  expect(press('{', 'BracketLeft', { shiftKey })).toBe('Shift+CmdOrCtrl+[')
  expect(press('}', 'BracketRight', { shiftKey })).toBe('Shift+CmdOrCtrl+]')
  // Latin letters elsewhere than on a US keyboard are what they type, and ⇧1 isn't 1.
  expect(press('z', 'KeyW')).toBe(null)
  expect(press('w', 'KeyZ')).toBe('CmdOrCtrl+W')
  expect(press('!', 'Digit1', { shiftKey })).toBe(null)
  // . is among the letters on a Dvorak keyboard.
  expect(press('.', 'KeyE')).toBe('CmdOrCtrl+.')
  // Thai and Hindi have letters that are marks.
  expect(press('ी', 'KeyR')).toBe('CmdOrCtrl+R')
})

test('a stuck page runs nothing that the menu has as something else, or not at all', () => {
  const press = (name: string, code: string, shiftKey = false) =>
    wayOut({ key: name, code, metaKey: IS_MAC, ctrlKey: !IS_MAC, altKey: false, shiftKey })
  // Keyboard Shortcuts, on a Russian or Hebrew keyboard, and not Stop
  expect(press('.', 'Slash')).toBe(null)
  // The number pad
  for (let digit = 1; digit <= 9; digit++) expect(press(`${digit}`, `Numpad${digit}`)).toBe(null)
  expect(press('.', 'NumpadDecimal')).toBe(null)
  // Right to left, [ and ] are each on the other's key; on a French keyboard : is on that of .
  for (const shift of [false, true]) {
    expect(press(shift ? '{' : '[', 'BracketRight', shift)).toBe(null)
    expect(press(shift ? '}' : ']', 'BracketLeft', shift)).toBe(null)
  }
  expect(press(':', 'Period')).toBe(null)
  // With Shift, French . is on the key of ,
  expect(press('.', 'Comma', true)).toBe(null)
  expect(press('б', 'Comma')).toBe(null)
})
