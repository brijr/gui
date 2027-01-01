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

function key(name: string, more: Partial<Input> = {}): Input {
  const input = { type: 'keyDown', key: name, code: '', isAutoRepeat: false, isComposing: false }
  const held = { shift: false, control: !IS_MAC, alt: false, meta: IS_MAC }
  return { ...input, ...held, location: 0, modifiers: [], ...more } as Input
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
    ignored: false,
    waiting: [] as (() => void)[],
  }
  const wc = {
    getOSProcessId: () => state.pid,
    isDestroyed: () => state.destroyed,
    isDevToolsOpened: () => state.devTools,
    isLoading: () => state.loading,
    setIgnoreMenuShortcuts: (ignored: boolean) => {
      state.ignored = ignored
    },
    get mainFrame() {
      if (state.gone) throw new Error('Render frame was disposed')
      return {
        executeJavaScript: () => {
          state.asked++
          return new Promise<void>((resolve) => state.waiting.push(resolve))
        },
      }
    },
  } as unknown as ConstructorParameters<typeof StuckKeys>[0]
  const keys = new StuckKeys(wc, () => state.used, WAIT)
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
  return { state, keys, pass, answer }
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

test('after the click that got it stuck, the first press works', async () => {
  const { keys, pass, answer, state } = page()
  keys.click()
  // It still answers as it's clicked, and for a moment after the last click.
  answer()
  await pass(WAIT * 1.5)
  keys.click()
  await pass(WAIT * 1.5)
  answer()
  expect(state.asked).toBe(0)
  await pass(SECOND * 2 + WAIT)
  expect(keys.takes(key('t'))).toBe(true)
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
  ['closed', { destroyed: true }],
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

test('free for a moment and stuck again, it still hands nothing on', async () => {
  const { keys, pass, answer, state } = page()
  keys.takes(key('.'))
  await pass(SECOND * 2)
  keys.takes(key('t'))
  answer()
  await pass(SECOND * 20)
  expect(state.ignored).toBe(true)
  // And it’s known to be, without another click.
  expect(keys.takes(key('t'))).toBe(true)
  answer()
  await pass(WAIT)
  answer()
  await pass(WAIT * 2)
  expect(state.ignored).toBe(false)
})

test('the page after it hears the menu’s keys, also after a crash', async () => {
  for (const crashed of [false, true]) {
    const { keys, pass, answer, state } = page()
    keys.takes(key('.'))
    await pass(SECOND * 2)
    keys.takes(key('r'))
    state.gone = crashed
    keys.over()
    answer()
    await pass(WAIT * 2)
    expect(state.ignored).toBe(false)
    state.gone = false
    expect(keys.takes(key('r'))).toBe(false)
  }
})

test('which keys get the user out', () => {
  const press = (name: string, more: object = {}) =>
    wayOut({
      key: name,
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
