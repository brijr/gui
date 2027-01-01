import { afterEach, expect, jest, test } from 'bun:test'
import { type Input, Menu } from 'electron'
import { StuckKeys } from '../src/main/stuck-keys'
import { IS_MAC } from '../src/shared/platform'

// Keys at random in a page that gets stuck, works in turns, crashes and moves on at random: a
// key never runs twice, a page that hears its keys keeps them, and the menu gets them back.

const WAIT = 10
const SECOND = WAIT * 4
/** Runs of each kind of crash: about a second in all */
const RUNS = 1_000

const realNow = performance.now
let clock = 0
afterEach(() => {
  jest.useRealTimers()
  performance.now = realNow
  Reflect.deleteProperty(Menu, 'getApplicationMenu')
})

/** The same numbers each time, for the same seed */
function numbers(seed: number) {
  let at = seed
  return () => {
    at = (at * 1664525 + 1013904223) >>> 0
    return at / 2 ** 32
  }
}

/** What becomes of a question to a page that has crashed */
const CRASHES = ['it says so', 'it never answers', 'it has no frame'] as const
/** In `turns`, it hears its keys but answers nothing. */
type Mode = 'calm' | 'stuck' | 'turns' | 'crashed'

interface Press {
  id: number
  at: number
  /** The menu's, and the user's */
  menus: boolean
}

/** What went wrong in one run, if anything did. */
async function run(seed: number, crash: (typeof CRASHES)[number]): Promise<string[]> {
  const random = numbers(seed)
  const wrong = new Set<string>()
  const ran: number[] = []
  const page = { mode: 'calm' as Mode, until: 0, process: 7, used: 0, closed: false, own: false }
  let ignored = false
  let asked = 0
  let presses = 0
  let taken = 0
  let takenAt = Number.NEGATIVE_INFINITY
  let current = 0
  /** Since when the menu should have its keys back */
  let owed: number | null = null
  let given: Press[] = []
  let questions: (() => void)[] = []

  jest.useFakeTimers()
  clock = 0
  performance.now = () => clock
  const item = { accelerator: 'CmdOrCtrl+T', enabled: true, click: () => ran.push(current) }
  Object.assign(Menu, { getApplicationMenu: () => ({ items: [item] }) })
  const open = () => {
    if (page.closed) throw new Error('Object has been destroyed')
  }
  const wc = {
    getOSProcessId: () => (page.mode === 'crashed' ? 0 : page.process),
    isDestroyed: () => page.closed,
    isDevToolsOpened: () => false,
    isLoading: () => {
      open()
      return false
    },
    setIgnoreMenuShortcuts: (on: boolean) => {
      open()
      ignored = on
    },
    focusedFrame: null,
    get mainFrame() {
      open()
      const crashed = page.mode === 'crashed'
      if (crashed && crash === 'it has no frame') throw new Error('Render frame was disposed')
      return {
        executeJavaScript: () => {
          asked++
          if (crashed && crash === 'it says so') return Promise.reject(new Error('disposed'))
          return new Promise<void>((resolve) => {
            if (!crashed) questions.push(resolve)
          })
        },
      }
    },
  } as unknown as ConstructorParameters<typeof StuckKeys>[0]
  const keys = new StuckKeys(
    wc,
    (pid) => (pid === page.process && page.mode !== 'crashed' ? page.used : undefined),
    WAIT,
  )

  /** The page gets one, and hands it on unless it has a use for it. */
  const arrive = ({ id, at, menus }: Press) => {
    keys.heard()
    if (at > takenAt && ignored) owed ??= clock
    if (page.own || !menus || ignored) return
    if (at < takenAt) wrong.add('a key from before the last one taken ran')
    ran.push(id)
  }
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at++) {
      clock++
      if (page.mode === 'stuck' || page.mode === 'turns') {
        page.used += 1 / 1000
        if (clock >= page.until) page.mode = 'calm'
      }
      if (page.mode === 'calm' || page.mode === 'turns')
        for (const key of given.splice(0)) arrive(key)
      if (page.mode === 'calm') for (const answer of questions.splice(0)) answer()
      jest.advanceTimersByTime(1)
      for (let turn = 0; turn < 8; turn++) await Promise.resolve()
      if (!ignored || page.closed) owed = null
      if (owed !== null && clock - owed > WAIT + 1) wrong.add('the menu has to wait for its keys')
    }
  }
  const press = (menus: boolean) => {
    if (page.mode === 'crashed' || page.closed) return
    current = ++presses
    const held = { meta: IS_MAC, control: !IS_MAC, alt: false, shift: false }
    const input = menus ? { key: 't', code: 'KeyT' } : { key: 'c', code: 'KeyC' }
    if (!keys.takes({ type: 'keyDown', ...input, ...held } as Input)) {
      given.push({ id: presses, at: clock, menus })
      return
    }
    jest.advanceTimersByTime(0)
    taken++
    takenAt = clock
    owed = null
    if (page.mode !== 'stuck') wrong.add('a key was taken from a page that hears them')
  }
  const moveOn = (elsewhere: boolean) => {
    given = []
    questions = []
    page.mode = 'calm'
    if (elsewhere) Object.assign(page, { process: page.process + 1, used: 0 })
    owed = null
    keys.over()
  }

  for (let step = 0; step < 40; step++) {
    const what = random()
    const { mode } = page
    if (what < 0.45) press(random() < 0.8)
    else if (what < 0.7 && mode === 'calm') {
      page.mode = what < 0.6 ? 'stuck' : 'turns'
      page.until = clock + Math.floor(random() * SECOND * 6)
    } else if (what < 0.76 && mode !== 'crashed') {
      page.mode = 'crashed'
      given = []
      if (crash !== 'it never answers') questions = []
      // Gui is told at once, or a little later.
      if (random() < 0.5) await pass(random() * 30)
      keys.over()
    } else if (what < 0.84 && (mode === 'crashed' || mode === 'calm'))
      moveOn(mode === 'crashed' || random() < 0.5)
    else if (what < 0.87) page.own = !page.own
    else if (what < 0.875) {
      page.closed = true
      given = []
      questions = []
    }
    await pass(Math.floor(random() * (random() < 0.3 ? SECOND * 2.5 : WAIT * 2)))
  }
  if (page.mode === 'crashed' && !page.closed) moveOn(true)
  page.until = clock
  await pass(WAIT * 12)
  if (ignored && !page.closed) wrong.add('the menu never gets its keys back')
  const before = asked
  await pass(SECOND * 5)
  if (asked !== before) wrong.add('the page is asked on and on')
  if (asked > presses + taken * 2 + 2) wrong.add('the page is asked too often')
  if (new Set(ran).size !== ran.length) wrong.add('a key ran twice')
  tally.taken += taken
  tally.ran += ran.length
  jest.clearAllTimers()
  return [...wrong]
}

const tally = { taken: 0, ran: 0 }

test('whatever becomes of the page, no key runs twice and none is kept from it or the menu', async () => {
  const failures: string[] = []
  for (const crash of CRASHES)
    for (let seed = 1; seed <= RUNS; seed++)
      for (const wrong of await run(seed * 7919, crash))
        failures.push(`${wrong} (run ${seed}, crashed: ${crash})`)
  expect(failures).toEqual([])
  // Enough happened for that to mean something.
  expect(tally.taken).toBeGreaterThan(RUNS / 4)
  expect(tally.ran).toBeGreaterThan(RUNS)
})
