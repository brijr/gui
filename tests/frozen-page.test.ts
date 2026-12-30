import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Input, WebContents } from 'electron'
import {
  type Disturbance,
  isPaste,
  look,
  type ProcessUse,
  type Reading,
  stoodStill,
  stoppedResponding,
  type Unanswered,
  watchForFreeze,
} from '../src/main/frozen-page'

const WAIT = 20
/** Waits before a page is ended whatever it's doing (frozen-page.ts) */
const MOST_WAITS = 16

// Time passes only as `pass` has it: a slow test machine runs timers late, which the watchdog
// rightly takes for main held up.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

/** Lets `ms` pass, one at a time, and what waited on each run. */
async function pass(ms: number) {
  for (let at = 0; at < ms; at++) {
    jest.advanceTimersByTime(1)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }
}
/** Past the moment before a page is asked, two waits, and its trace. */
const settled = () => pass(WAIT * 5)
/** Past every wait a page can be given. */
const longest = () => pass(WAIT * (MOST_WAITS + 8))

const press = (key: string, code: string, held: Partial<Input> = {}) =>
  ({
    type: 'keyDown',
    key,
    code,
    control: false,
    meta: false,
    shift: false,
    alt: false,
    ...held,
  }) as Input
const CTRL = press('Control', 'ControlLeft', { control: true })
const CTRL_V = press('v', 'KeyV', { control: true })

/** 3 of 80 MB */
const MEMORY = { workingSetSize: 3 * 1024, peakWorkingSetSize: 80 * 1024 }
const reading = (processes: ProcessUse[], total = 0, idle = 0, free = 0): Reading => ({
  processes,
  cores: { total, idle },
  free,
})

/**
 * A page that answers after `delay`, or once told to, and is ended after `patience` idle waits,
 * on a machine half its cores of which are busy, or all while `full`. While `busy`, its process
 * computes flat out; while `mainBusy`, Gui's main process does. `jump` moves the watchdog's clock on past its
 * timers, as when main is held up.
 */
function page(delay = 0, patience = 2) {
  const state = {
    delay,
    pid: 1,
    loading: false,
    devTools: false,
    asked: 0,
    /** Times the watchdog read what Gui and the machine used: once after each wait */
    read: 0,
    pasted: 0,
    busy: false,
    mainBusy: false,
    full: false,
    /** It crashed, and the system is still saving a dump of it */
    crashed: false,
    /** CPU times can't be read */
    blind: false,
    jump: 0,
    disturbance: null as Disturbance | null,
    /** What happens while it's traced */
    tracing: () => {},
    /** Answers what it was asked last, or has that fail, as it does when a page crashes */
    answer: () => {},
    refuse: () => {},
  }
  const log: string[] = []
  const ended: Unanswered[] = []
  const back: Unanswered[] = []
  const now = () => Date.now() + state.jump
  // CPU seconds used so far, without what `jump` adds.
  let pageCpu = 0
  let mainCpu = 0
  let idle = 0
  let last = Date.now()
  const ticker = setInterval(() => {
    const at = Date.now()
    if (state.busy) pageCpu += (at - last) / 1000
    if (state.mainBusy) mainCpu += (at - last) / 1000
    if (!state.full) idle += (at - last) / 2
    last = at
  }, 2)
  const wc = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isLoadingMainFrame: () => state.loading,
    isDevToolsOpened: () => state.devTools,
    getOSProcessId: () => state.pid,
    mainFrame: {
      executeJavaScript: () => {
        state.asked++
        return new Promise<void>((resolve, reject) => {
          state.answer = resolve
          state.refuse = () => reject(new Error('Render frame was disposed'))
          if (state.delay !== Infinity) setTimeout(resolve, state.delay)
        })
      },
    },
    paste: () => {
      state.pasted++
    },
    pasteAndMatchStyle: () => {
      state.pasted++
    },
  })
  watchForFreeze(
    wc as unknown as WebContents,
    {
      patience,
      trace: async (pid) => {
        log.push(`trace ${pid}`)
        state.tracing()
        await new Promise((resolve) => setTimeout(resolve, WAIT / 3))
      },
      revive: (unanswered) => {
        log.push('revive')
        ended.push(unanswered)
        state.pid++
        state.delay = 0
        state.busy = false
        state.crashed = false
      },
      cameBack: (unanswered) => {
        log.push('came back')
        back.push(unanswered)
      },
      read: () => {
        state.read++
        if (state.blind) return reading([{ pid: state.pid, type: 'Tab' }])
        const at = Date.now()
        const processes = [
          { pid: state.pid, type: 'Tab', cpu: pageCpu, memory: MEMORY },
          { pid: 100, type: 'Browser', cpu: mainCpu },
          // The user's own preview, computing all the time.
          { pid: 200, type: 'Tab', cpu: at / 1000 },
        ]
        return reading(processes, at, idle, 312 * 1024)
      },
      crashed: (pid) => state.crashed && pid === state.pid,
      disturbance: () => state.disturbance,
      now,
    },
    WAIT,
  )
  /** Until it went `count` full waits without an answer, as the next one starts. */
  const waits = async (count: number) => {
    for (let ms = 0; state.read < count && ms < WAIT * MOST_WAITS; ms++) await pass(1)
    expect(state.read).toBe(count)
  }
  const stop = () => clearInterval(ticker)
  return { wc, state, log, ended, back, now, waits, stop }
}

test('a page that answers is left alone, and nothing is read of it or the machine', async () => {
  const { wc, state, log, stop } = page()
  wc.emit('focus')
  await settled()
  stop()
  expect(state.asked).toBe(1)
  expect(state.read).toBe(0)
  expect(log).toEqual([])
})

test.each([
  ['the keyboard', 'keyboard', 'focus', undefined],
  ['a key', 'key', 'before-input-event', press('a', 'KeyA')],
  ['Ctrl alone', 'key', 'before-input-event', CTRL],
  ['a click', 'click', 'before-mouse-event', { type: 'mouseDown' }],
] as const)(
  'a page that sits idle is traced and revived once it gets %s',
  async (_what, asked, event, input) => {
    const { wc, state, log, ended, stop } = page(Infinity)
    wc.emit(event, {}, input)
    // Turned to again meanwhile, it isn't asked twice.
    wc.emit('focus')
    await settled()
    expect(log).toEqual(['trace 1', 'revive'])
    expect(state.asked).toBe(1)
    expect(ended).toEqual([
      expect.objectContaining({ asked, state: 'idle', page: 0, rest: 0, after: null }),
    ])
    expect(ended[0]).toMatchObject({ memory: MEMORY, free: 312 * 1024 })
    expect(ended[0].machine).toBeCloseTo(0.5)
    // In its new process it answers, and it's still watched.
    wc.emit('focus')
    await settled()
    stop()
    expect(state.asked).toBe(2)
    expect(log).toEqual(['trace 1', 'revive'])
  },
)

test.each([2, 5])('an idle page is ended once it missed %i waits in a row', async (patience) => {
  const { wc, state, log, ended, stop } = page(Infinity, patience)
  wc.emit('focus')
  await longest()
  stop()
  expect(log).toEqual(['trace 1', 'revive'])
  expect(state.read).toBe(patience)
  expect(ended).toEqual([expect.objectContaining({ state: 'idle' })])
})

test.each([
  ['a key', CTRL],
  ['a paste', CTRL_V],
])('a page that crashed is ended after the wait %s went unanswered', async (_what, input) => {
  const { wc, state, log, ended, now, stop } = page(Infinity, 5)
  state.crashed = true
  // Neither makes a crashed page any slower to answer.
  state.mainBusy = true
  state.disturbance = { at: now(), by: 'wake' }
  wc.emit('before-input-event', {}, input)
  await settled()
  stop()
  expect(log).toEqual(['trace 1', 'revive'])
  expect(state.read).toBe(1)
  expect(ended).toEqual([expect.objectContaining({ state: 'crashed' })])
  expect(stoppedResponding(ended[0])).toStartWith('stopped responding to a ')
  expect(stoppedResponding(ended[0])).toContain(': crashed 0 s')
})

test('waits a page spent computing are not ones it sat idle', async () => {
  const { wc, state, log, waits, stop } = page(Infinity, 5)
  state.busy = true
  wc.emit('focus')
  await waits(4)
  state.busy = false
  await longest()
  stop()
  expect(log).toEqual(['trace 1', 'revive'])
  expect(state.read).toBe(4 + 5)
})

test.each([
  ['Ctrl+V', CTRL_V],
  ['⌘V', press('v', 'KeyV', { meta: true })],
  ['Ctrl+Shift+V', press('V', 'KeyV', { control: true, shift: true })],
  ['⌥⇧⌘V', press('◊', 'KeyV', { meta: true, shift: true, alt: true })],
  ['Ctrl+V on an Arabic layout', press('ر', 'KeyV', { control: true })],
  ['Ctrl+V on Dvorak', press('v', 'Period', { control: true })],
  ['Shift+Insert', press('Insert', 'Insert', { shift: true })],
])('%s is a paste', (_keys, input) => {
  expect(isPaste(input)).toBe(true)
})

test.each([
  ['V', press('v', 'KeyV')],
  ['Ctrl', CTRL],
  ['Ctrl+C', press('c', 'KeyC', { control: true })],
  ['Ctrl+Insert, which copies', press('Insert', 'Insert', { control: true })],
  ['⌥⌘V, Voice mode', press('√', 'KeyV', { meta: true, alt: true })],
  ['V let go', { ...CTRL_V, type: 'keyUp' }],
])('%s is not a paste', (_keys, input) => {
  expect(isPaste(input)).toBe(false)
})

test('a page just pasted into is given the longest wait, however idle', async () => {
  const answers = page(WAIT * 10)
  answers.wc.emit('before-input-event', {}, CTRL_V)
  await pass(WAIT * 14)
  answers.stop()
  expect(answers.log).toEqual(['came back'])
  expect(answers.back).toEqual([expect.objectContaining({ asked: 'paste', state: 'idle' })])

  const frozen = page(Infinity)
  frozen.wc.emit('before-input-event', {}, CTRL_V)
  await longest()
  frozen.stop()
  expect(frozen.log).toEqual(['trace 1', 'revive'])
  expect(frozen.state.read).toBe(MOST_WAITS)
  expect(frozen.ended).toEqual([expect.objectContaining({ asked: 'paste', state: 'idle' })])
})

test('a paste counts until the page is asked, whatever had it asked', async () => {
  // Ctrl has it asked in a moment; V comes before that.
  const pasted = page(Infinity)
  pasted.wc.emit('before-input-event', {}, CTRL)
  pasted.wc.emit('before-input-event', {}, CTRL_V)
  await longest()
  pasted.stop()
  expect(pasted.state.asked).toBe(1)
  expect(pasted.ended).toEqual([expect.objectContaining({ asked: 'paste' })])

  // Asked, and only then pasted into: it isn't the paste that holds it.
  const already = page(Infinity)
  already.wc.emit('focus')
  await pass(WAIT)
  already.wc.emit('before-input-event', {}, CTRL_V)
  await settled()
  already.stop()
  expect(already.state.read).toBe(2)
  expect(already.ended).toEqual([expect.objectContaining({ asked: 'keyboard' })])

  // Pasted into a while ago, which it took in at once.
  const before = page()
  before.wc.emit('before-input-event', {}, CTRL_V)
  await settled()
  before.state.delay = Infinity
  before.wc.emit('focus')
  await settled()
  before.stop()
  expect(before.ended).toEqual([expect.objectContaining({ asked: 'keyboard' })])
})

test('a paste from a menu is heard, and has the page asked', async () => {
  for (const paste of ['paste', 'pasteAndMatchStyle'] as const) {
    const { wc, state, ended, stop } = page(Infinity)
    wc[paste]()
    expect(state.pasted).toBe(1)
    await longest()
    stop()
    expect(ended).toEqual([expect.objectContaining({ asked: 'paste' })])
  }
})

test('the pointer moving over a page asks nothing', async () => {
  const { wc, state, stop } = page(Infinity)
  wc.emit('before-mouse-event', {}, { type: 'mouseMove' })
  await settled()
  stop()
  expect(state.asked).toBe(0)
})

test('a page that is only slow is left alone', async () => {
  // It answers in the second wait, or as it is traced.
  for (const delay of [WAIT * 1.5, WAIT * 2.15]) {
    const { wc, log, stop } = page(delay)
    wc.emit('focus')
    await settled()
    stop()
    expect(log).not.toContain('revive')
  }
})

test('a page that is loading or being debugged is not asked', async () => {
  for (const busy of ['loading', 'devTools'] as const) {
    const { wc, state, stop } = page(Infinity)
    state[busy] = true
    wc.emit('focus')
    await settled()
    stop()
    expect(state.asked).toBe(0)
  }
})

test('a page that crashed, or loads again, meanwhile is not ended', async () => {
  for (const meanwhile of ['crashed', 'loads again', 'loads again as it is traced'] as const) {
    const { wc, state, log, stop } = page(Infinity)
    if (meanwhile === 'loads again as it is traced')
      state.tracing = () => wc.emit('did-start-loading')
    wc.emit('focus')
    await pass(WAIT)
    if (meanwhile === 'crashed') state.pid = 2
    // A reload in the same process: the old page never answers, and the new one isn't asked.
    else if (meanwhile === 'loads again') wc.emit('did-start-loading')
    await settled()
    stop()
    expect(log).not.toContain('revive')
  }
})

test('a page busy computing is given time, and answers', async () => {
  const { wc, state, log, stop } = page(WAIT * 8)
  state.busy = true
  wc.emit('focus')
  await pass(WAIT * 12)
  stop()
  expect(log).toEqual([])
  expect(state.read).toBeGreaterThan(2)
})

test('a page that never stops computing is ended as busy, after the longest wait', async () => {
  const { wc, state, log, ended, stop } = page(Infinity)
  state.busy = true
  wc.emit('focus')
  await settled()
  expect(log).toEqual([])
  await longest()
  stop()
  expect(log).toEqual(['trace 1', 'revive'])
  expect(ended).toEqual([expect.objectContaining({ state: 'busy', after: null })])
  expect(ended[0].page).toBeGreaterThan(0.5)
  // Each of its waits counted.
  expect(ended[0].ms).toBe(MOST_WAITS * WAIT)
})

test('an idle page waits while Gui works on what it may be waiting for', async () => {
  const { wc, state, log, ended, stop } = page(WAIT * 8)
  state.mainBusy = true
  wc.emit('focus')
  await pass(WAIT * 12)
  expect(log).toEqual([])
  // It would have answered; one that doesn't is ended in the end, as waiting.
  state.delay = Infinity
  wc.emit('focus')
  await longest()
  stop()
  expect(ended).toEqual([expect.objectContaining({ state: 'waiting', page: 0 })])
  expect(ended[0].rest).toBeGreaterThan(0.5)
})

test('an idle page waits for its turn while the machine has no core to spare', async () => {
  const { wc, state, log, ended, stop } = page(WAIT * 8)
  state.full = true
  wc.emit('focus')
  await pass(WAIT * 12)
  expect(log).toEqual([])
  // One that never answers is ended in the end, and soon again once the machine has room.
  state.delay = Infinity
  wc.emit('focus')
  await longest()
  expect(ended).toEqual([expect.objectContaining({ state: 'waiting', page: 0 })])
  expect(ended[0].machine).toBeCloseTo(1)
  state.full = false
  state.delay = Infinity
  wc.emit('focus')
  await pass(WAIT * 5)
  stop()
  expect(ended).toHaveLength(2)
  expect(ended[1].state).toBe('idle')
})

test('a wait main or the machine held up does not count', async () => {
  // The machine sleeps during its first wait; the page answers in its third.
  const answers = page(WAIT * 2.6)
  answers.wc.emit('focus')
  await pass(WAIT * 1.2)
  answers.state.jump += WAIT * 20
  await settled()
  answers.stop()
  expect(answers.log).toEqual([])

  // One that never answers is still ended, two fair waits later, and the report says so.
  const frozen = page(Infinity)
  frozen.wc.emit('focus')
  await pass(WAIT * 1.2)
  frozen.state.jump += WAIT * 20
  await settled()
  frozen.stop()
  expect(frozen.log).toEqual(['trace 1', 'revive'])
  expect(frozen.ended).toEqual([expect.objectContaining({ state: 'idle', heldUp: 1 })])

  // One that sits idle for two more and then answers is told of, without the time held up.
  const late = page(Infinity, 5)
  late.wc.emit('focus')
  await late.waits(1)
  late.state.jump += WAIT * 20
  await late.waits(4)
  late.state.answer()
  await settled()
  late.stop()
  expect(late.back).toEqual([expect.objectContaining({ state: 'idle', heldUp: 1 })])
  expect(late.back[0].ms).toBeLessThan(WAIT * 10)
})

test('a page asked while main is held up every wait is left alone, and asked again later', async () => {
  const { wc, state, log, stop } = page(Infinity)
  const holdUp = setInterval(() => {
    state.jump += WAIT * 2
  }, WAIT / 2)
  wc.emit('focus')
  await longest()
  clearInterval(holdUp)
  expect(log).toEqual([])
  wc.emit('focus')
  await settled()
  stop()
  expect(state.asked).toBe(2)
  expect(log).toEqual(['trace 1', 'revive'])
})

test('just after the machine wakes, an idle page is given time', async () => {
  const { wc, state, log, ended, now, stop } = page(WAIT * 8)
  state.disturbance = { at: now(), by: 'wake' }
  wc.emit('focus')
  await pass(WAIT * 12)
  expect(log).toEqual([])
  // Once the machine has been awake a while, a page that doesn't answer is ended again.
  state.delay = Infinity
  state.disturbance = { at: now() - (MOST_WAITS - 3) * WAIT, by: 'gpu' }
  wc.emit('focus')
  await pass(WAIT * 9)
  stop()
  expect(log).toEqual(['trace 1', 'revive'])
  expect(ended).toEqual([expect.objectContaining({ state: 'idle', after: 'gpu' })])
})

test('a page whose CPU time cannot be read is ended as before, once idle or not', async () => {
  const { wc, state, log, ended, stop } = page(Infinity)
  state.blind = true
  state.busy = true
  wc.emit('focus')
  await settled()
  stop()
  expect(log).toEqual(['trace 1', 'revive'])
  expect(ended).toEqual([
    expect.objectContaining({ state: 'unknown', page: null, rest: null, memory: null }),
  ])
})

test('a page that sat idle and then answers is told of, as its last full wait looked', async () => {
  const { wc, state, log, back, waits, stop } = page(Infinity, 5)
  wc.emit('before-mouse-event', {}, { type: 'mouseDown' })
  await waits(3)
  state.answer()
  await settled()
  stop()
  expect(log).toEqual(['came back'])
  // Nothing is read of the wait its answer cut short.
  expect(state.read).toBe(3)
  expect(back).toEqual([
    expect.objectContaining({ asked: 'click', state: 'idle', page: 0, rest: 0, memory: MEMORY }),
  ])
  expect(back[0]).toMatchObject({ free: 312 * 1024, heldUp: 0, after: null })
  expect(back[0].machine).toBeCloseTo(0.5)
})

type Page = ReturnType<typeof page>

test.each<[string, (page: Page) => void]>([
  ['was busy', ({ state }) => (state.busy = true)],
  ['waited while Gui worked', ({ state }) => (state.mainBusy = true)],
  ['may have been busy, for all that could be read', ({ state }) => (state.blind = true)],
  [
    'was turned to as the machine woke',
    ({ state, now }) => (state.disturbance = { at: now(), by: 'wake' }),
  ],
  [
    'was turned to as the GPU process came back',
    ({ state, now }) => (state.disturbance = { at: now(), by: 'gpu' }),
  ],
])('a page that %s and then answers is not told of', async (_what, set) => {
  const watched = page(Infinity, 5)
  set(watched)
  watched.wc.emit('focus')
  await watched.waits(4)
  watched.state.answer()
  await settled()
  watched.stop()
  expect(watched.log).toEqual([])
})

test.each<[string, number, (page: Page) => void]>([
  ['answers after a single wait', 1, ({ state }) => state.answer()],
  ['crashes', 3, ({ state }) => state.refuse()],
  [
    'is another process by then',
    3,
    ({ state }) => {
      state.pid = 2
      state.answer()
    },
  ],
  [
    'loads again',
    3,
    ({ wc, state }) => {
      wc.emit('did-start-loading')
      state.answer()
    },
  ],
  [
    'answers as the machine wakes',
    3,
    ({ state }) => {
      state.jump += WAIT * 20
      state.answer()
    },
  ],
])('a page that sat idle and then %s is not told of', async (_what, count, then) => {
  const watched = page(Infinity, 5)
  watched.wc.emit('focus')
  await watched.waits(count)
  then(watched)
  await settled()
  watched.stop()
  expect(watched.log).toEqual([])
})

test('what a page did is read from its own process, main and the GPU process', () => {
  const before = reading([
    { pid: 1, type: 'Tab', cpu: 10 },
    { pid: 2, type: 'Browser', cpu: 5 },
    { pid: 3, type: 'GPU', cpu: 7 },
    { pid: 4, type: 'Tab', cpu: 0 },
    { pid: 5, type: 'Utility', cpu: 0 },
  ])
  const after = (page: number, browser: number, gpu: number) =>
    reading([
      { pid: 1, type: 'Tab', cpu: 10 + page },
      { pid: 2, type: 'Browser', cpu: 5 + browser },
      { pid: 3, type: 'GPU', cpu: 7 + gpu },
      // Another page, and a helper (the iPhone's): neither is waited on.
      { pid: 4, type: 'Tab', cpu: 100 },
      { pid: 5, type: 'Utility', cpu: 100 },
      // Started meanwhile: it has no earlier time to count from.
      { pid: 6, type: 'GPU', cpu: 50 },
    ])
  const busy = look(1, before, after(2, 0, 0), 2000)
  expect(busy.state).toBe('busy')
  expect(busy.page).toBeCloseTo(1)
  expect(busy.rest).toBeCloseTo(0)
  const waiting = look(1, before, after(0.01, 0.6, 0.6), 2000)
  expect(waiting.state).toBe('waiting')
  expect(waiting.page).toBeCloseTo(0.005)
  expect(waiting.rest).toBeCloseTo(0.6)
  expect(look(1, before, after(0.01, 0.1, 0.1), 2000).state).toBe('idle')
  expect(look(1, null, after(2, 0, 0), 2000).state).toBe('unknown')
  expect(look(9, before, after(2, 0, 0), 2000).state).toBe('unknown')
})

test('the page’s memory and what the machine did over the wait are read with it', () => {
  const page = { pid: 1, type: 'Tab', cpu: 10 }
  const other = { pid: 2, type: 'Tab', cpu: 0, memory: { ...MEMORY, workingSetSize: 1 } }
  // Four cores, over 2 s: 8 s in all, 240 ms of them idle.
  const before = reading([page], 100_000, 60_000, 900_000)
  const after = reading([other, { ...page, memory: MEMORY }], 108_000, 60_240, 312 * 1024)
  const seen = look(1, before, after, 2000)
  expect(seen).toMatchObject({ state: 'waiting', memory: MEMORY, free: 312 * 1024 })
  expect(seen.machine).toBeCloseTo(0.97)
  // 480 ms of them idle: the page could have run, and didn't.
  const room = reading([page], 108_000, 60_480)
  expect(look(1, before, room, 2000)).toMatchObject({ state: 'idle', machine: 0.94 })

  // Each is left out where it can't be read: Electron gives no memory on Linux, and Windows,
  // Node and Electron all give 0 for what they couldn't tell.
  const nothing = { memory: null, machine: null, free: null }
  expect(look(1, reading([page]), reading([page]), 2000)).toMatchObject({
    state: 'idle',
    ...nothing,
  })
  const zero = { workingSetSize: 0, peakWorkingSetSize: 0 }
  expect(look(1, reading([page]), reading([{ ...page, memory: zero }]), 2000)).toMatchObject(
    nothing,
  )
  // The machine's is of a wait, so the first has none.
  expect(look(1, null, after, 2000)).toMatchObject({ memory: MEMORY, machine: null })
})

test('a crash report says how a page that stopped answering looked, in fixed words', () => {
  // Nothing read of its memory or the machine: neither is mentioned.
  const unanswered: Unanswered = {
    asked: 'keyboard',
    state: 'idle',
    ms: 4210,
    page: 0.004,
    rest: 0.031,
    memory: null,
    machine: null,
    free: null,
    heldUp: 0,
    after: null,
  }
  expect(stoppedResponding(unanswered)).toBe(
    'stopped responding to the keyboard: idle 4 s, page cpu 0%, main+gpu cpu 3%',
  )
  const read = { memory: MEMORY, machine: 0.97, free: 312 * 1024 }
  expect(stoppedResponding({ ...unanswered, ...read, asked: 'paste', ms: 32_100 })).toBe(
    'stopped responding to a paste: idle 32 s, page cpu 0%, main+gpu cpu 3%, page 3 of 80 MB in memory, machine cpu 97%, 312 MB free',
  )
  expect(stoppedResponding({ ...unanswered, ...read, heldUp: 2, after: 'wake' })).toEndWith(
    ', 312 MB free, 2 held up, after a wake',
  )
  expect(
    stoppedResponding({
      ...unanswered,
      asked: 'click',
      state: 'busy',
      ms: 30_000,
      page: 0.97,
      heldUp: 2,
    }),
  ).toBe('stopped responding to a click: busy 30 s, page cpu 97%, main+gpu cpu 3%, 2 held up')
  expect(
    stoppedResponding({
      ...unanswered,
      asked: 'key',
      state: 'unknown',
      page: null,
      rest: null,
      after: 'wake',
    }),
  ).toBe('stopped responding to a key: unknown 4 s, after a wake')
  expect(stoppedResponding({ ...unanswered, after: 'gpu' })).toEndWith(', after a GPU restart')

  // One that answered after all is told of in the same words.
  expect(stoodStill({ ...unanswered, ...read, asked: 'paste', ms: 12_340 })).toBe(
    'stood still (answered 12 s after a paste: idle, page cpu 0%, main+gpu cpu 3%, page 3 of 80 MB in memory, machine cpu 97%, 312 MB free)',
  )
  expect(stoodStill({ ...unanswered, heldUp: 1 })).toBe(
    'stood still (answered 4 s after the keyboard: idle, page cpu 0%, main+gpu cpu 3%, 1 held up)',
  )
})

test('on Windows, a release waits longer, and reports a page that stood still once', async () => {
  const script = join(import.meta.dirname, 'fast', 'page-reports.ts')
  const { stdout } = await promisify(execFile)(process.execPath, [script])
  expect(stdout).toContain('Reports of pages that stood still passed.')
}, 10_000)
