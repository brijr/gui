import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { STUCK_MS, StuckPage } from '../src/main/stuck-page'

/** Between the watch's looks */
const WAIT = 10
/** How long a page may compute before it's ended, at this pace: 18 waits */
const LIMIT = (STUCK_MS / 500) * WAIT

// Time passes only as `pass` has it: a slow test machine runs timers late, which the watch
// rightly takes for Gui held up.
let clock = 0
const realNow = performance.now
beforeEach(() => {
  jest.useFakeTimers()
  clock = 0
  performance.now = () => clock
})
afterEach(() => {
  jest.useRealTimers()
  performance.now = realNow
})

/** A page in a preview, computing at `rate` of a core, that answers only once told to. */
function page({ rate = 1 } = {}) {
  const state = {
    rate,
    pid: 7,
    used: 100 as number | undefined,
    loading: true,
    devTools: false,
    destroyed: false,
    gone: false,
    asked: 0,
    reads: 0,
    ended: 0,
    loads: [] as string[],
    answer: () => {},
    refuse: () => {},
  }
  const wc = {
    getOSProcessId: () => state.pid,
    isDestroyed: () => state.destroyed,
    isDevToolsOpened: () => state.devTools,
    isLoading: () => state.loading,
    get mainFrame() {
      if (state.gone) throw new Error('Render frame was disposed')
      return {
        executeJavaScript: () => {
          state.asked++
          return new Promise((resolve, reject) => {
            state.answer = () => resolve(0)
            state.refuse = () => reject(new Error('gone'))
          })
        },
      }
    },
  } as unknown as ConstructorParameters<typeof StuckPage>[0]
  const stuck = new StuckPage(
    wc,
    (pid) => {
      state.reads++
      return pid === 7 ? state.used : undefined
    },
    (again) => {
      state.ended++
      again()
    },
    WAIT,
  )
  const ask = (name: string) => stuck.asked(() => state.loads.push(name))
  /** Lets `ms` pass, one at a time, the page computing meanwhile, and what waited on each run. */
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at++) {
      clock++
      // A wait here stands for one of half a second.
      if (state.used !== undefined) state.used += (state.rate * WAIT) / 1000 / WAIT
      jest.advanceTimersByTime(1)
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    }
  }
  return { state, stuck, ask, pass }
}

test('a page that computes on and never answers is ended once, for the one asked for', async () => {
  const { state, ask, pass } = page()
  ask('next')
  await pass(LIMIT)
  expect(state.ended).toBe(0)
  await pass(WAIT * 2)
  expect(state.loads).toEqual(['next'])
  await pass(LIMIT * 5)
  expect(state.ended).toBe(1)
})

test('eight seconds of work are finished, and ten are too many', async () => {
  const second = WAIT * 2
  const { state, ask, pass } = page()
  ask('next')
  await pass(second * 9)
  expect(state.ended).toBe(0)
  await pass(second * 1)
  expect(state.ended).toBe(1)
})

test('with nothing asked for, nothing is asked or ended', async () => {
  const { state, pass } = page()
  await pass(LIMIT * 3)
  expect([state.asked, state.reads, state.ended]).toEqual([0, 0, 0])
})

test('a page that answers in the end is left alone, however slow the next one is', async () => {
  const { state, ask, pass } = page()
  ask('next')
  await pass(LIMIT - WAIT)
  state.answer()
  await pass(LIMIT * 5)
  expect(state.ended).toBe(0)
})

test('one that answers at once costs no look at what it computed', async () => {
  const { state, ask, pass } = page()
  ask('next')
  state.answer()
  await pass(LIMIT * 2)
  expect([state.reads, state.ended]).toEqual([0, 0])
})

test('a page that waits, and hardly computes, is left alone', async () => {
  const { state, ask, pass } = page({ rate: 0.02 })
  ask('next')
  await pass(LIMIT * 10)
  expect(state.ended).toBe(0)
})

test('a page short of a turn on a busy machine has as much computing to do', async () => {
  const { state, ask, pass } = page({ rate: 0.25 })
  ask('next')
  await pass(LIMIT * 3)
  expect(state.ended).toBe(0)
  await pass(LIMIT * 1.5)
  expect(state.ended).toBe(1)
})

test('several busy threads count as one', async () => {
  const { state, ask, pass } = page({ rate: 6 })
  ask('next')
  await pass(LIMIT - WAIT)
  expect(state.ended).toBe(0)
})

test('time Gui or the machine stood still doesn’t count', async () => {
  const { state, ask, pass } = page({ rate: 0 })
  ask('next')
  await pass(WAIT * 1.5)
  for (let nap = 0; nap < 40; nap++) {
    // Asleep in the middle of a wait: the timer comes late, and the page has computed on.
    clock += WAIT * 20
    state.used = (state.used ?? 0) + 1
    await pass(WAIT)
  }
  expect(state.ended).toBe(0)
})

test('one whose computing can’t be read is left alone', async () => {
  const { state, ask, pass } = page()
  state.used = undefined
  ask('next')
  await pass(LIMIT * 5)
  expect([state.reads, state.ended]).toEqual([1, 0])
})

test('with its DevTools open, it’s left to whoever is looking into it', async () => {
  const { state, ask, pass } = page()
  state.devTools = true
  ask('next')
  await pass(LIMIT * 5)
  expect(state.ended).toBe(0)
})

test('asked for twice, the first one’s time counts and the last one loads', async () => {
  const { state, ask, pass } = page()
  ask('first')
  await pass(LIMIT / 2)
  ask('second')
  await pass(LIMIT / 2 + WAIT * 2)
  expect(state.loads).toEqual(['second'])
  expect(state.asked).toBe(1)
})

test('asked for again after a rescue, a page that hangs again is ended again', async () => {
  const { state, ask, pass } = page()
  ask('first')
  await pass(LIMIT + WAIT * 2)
  ask('second')
  await pass(LIMIT + WAIT * 2)
  expect(state.loads).toEqual(['first', 'second'])
})

for (const [what, change] of [
  ['what was asked for came', ({ stuck }) => stuck.over()],
  ['the load was over without a page', ({ state }) => (state.loading = false)],
  ['another process has the preview', ({ state }) => (state.pid = 8)],
  ['the preview was closed', ({ state }) => (state.destroyed = true)],
  ['the page went away', ({ state }) => state.refuse()],
] as [string, (it: ReturnType<typeof page>) => void][]) {
  test(`nothing is ended once ${what}`, async () => {
    const it = page()
    it.ask('next')
    await it.pass(LIMIT / 2)
    change(it)
    await it.pass(LIMIT * 3)
    expect(it.state.ended).toBe(0)
  })
}

test('a request that’s over doesn’t give its time to the next', async () => {
  const { state, stuck, ask, pass } = page()
  ask('first')
  await pass(LIMIT - WAIT)
  stuck.over()
  ask('second')
  await pass(LIMIT - WAIT)
  expect(state.ended).toBe(0)
  await pass(WAIT * 3)
  expect(state.loads).toEqual(['second'])
})

test('with no page there to ask, as after a crash, the next request is watched all the same', async () => {
  const { state, ask, pass } = page()
  state.gone = true
  ask('first')
  await pass(WAIT)
  state.gone = false
  ask('second')
  await pass(LIMIT + WAIT * 2)
  expect(state.loads).toEqual(['second'])
})
