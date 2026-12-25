import { describe, expect, test } from 'bun:test'
import {
  AppWait,
  GIVE_UP_MS,
  LOAD_AGAIN_MS,
  LOOK_MS,
  nothingAnswered,
  SLOW_LOAD_AGAIN_MS,
  SLOW_LOOK_MS,
  type WaitOutcome,
} from '../src/main/app-wait'
import { deferred } from './deferred'

const PAGE = 'http://localhost:5173/'

/** Lets every promise callback that's ready run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * What the app's server does with a load: nothing listens (`closed`), something takes it and
 * hangs up (`hangs-up`), it answers with the page (`up`), without one (`no-page`: a file to
 * download, which the preview says nothing of), or with a page whose script it hangs up on
 * (`no-script`), or it holds it until the test says.
 */
type Server = 'closed' | 'hangs-up' | 'up' | 'no-page' | 'no-script' | 'holds'

/**
 * A wait over fake timers and a fake preview, which does with each load what the tab does:
 * the page shows (`shown`), or it fails as `did-fail-load` says (`failed`). A page without its
 * script shows too, unless the wait takes it (`cutShort`).
 */
function setup() {
  let clock = 0
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = []
  const preview = {
    server: 'closed' as Server,
    /** A load of someone else's is on its way (Try again, the agent's reload) */
    outside: false,
    /** When the port was asked */
    asked: [] as number[],
    lastAsked: '',
    /** When each of the wait's loads started */
    loads: [] as number[],
    inFlight: 0,
    mostAtOnce: 0,
    held: [] as Array<() => void>,
    gaveUp: [] as Array<{ at: number; url: string; failure: string }>,
    /** Answers to the port's question that the test holds back, oldest first */
    holdAnswers: false,
    heldAnswers: [] as Array<() => void>,
  }
  const wait: AppWait = new AppWait({
    answers: (url) => {
      preview.asked.push(clock)
      preview.lastAsked = url
      const open = preview.server !== 'closed'
      if (!preview.holdAnswers) return Promise.resolve(open)
      const answer = deferred<boolean>()
      preview.heldAnswers.push(() => answer.resolve(open))
      return answer.promise
    },
    load: (url) => {
      preview.loads.push(clock)
      preview.inFlight++
      preview.mostAtOnce = Math.max(preview.mostAtOnce, preview.inFlight)
      const done = () => {
        preview.inFlight--
      }
      const server = preview.server
      if (server === 'holds') {
        const held = deferred<void>()
        preview.held.push(() => {
          wait.shown()
          done()
          held.resolve()
        })
        return held.promise
      }
      if (server === 'up') wait.shown()
      else if (server === 'no-script') {
        if (!wait.cutShort(url, 'ERR_EMPTY_RESPONSE')) wait.shown()
      } else if (server !== 'no-page')
        wait.failed(url, server === 'closed' ? 'ERR_CONNECTION_REFUSED' : 'ERR_EMPTY_RESPONSE')
      done()
      return server === 'up' || server === 'no-script'
        ? Promise.resolve()
        : Promise.reject(new Error('failed'))
    },
    busy: () => preview.outside || preview.inFlight > 0,
    giveUp: (url, failure) => preview.gaveUp.push({ at: clock, url, failure }),
    now: () => clock,
    setTimer(run, ms) {
      const timer = { at: clock + ms, run, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
  })

  /** Time passes: due timers run in order. */
  async function pass(ms: number) {
    await settle()
    const until = clock + ms
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= until)
        .sort((a, b) => a.at - b.at)[0]
      if (!due) break
      clock = due.at
      due.cancelled = true
      due.run()
      await settle()
    }
    clock = until
    await settle()
  }

  const pending = () => timers.filter((timer) => !timer.cancelled).length
  const outcome = () => {
    const seen = { value: undefined as WaitOutcome | null | undefined }
    void wait.settled().then((value) => {
      seen.value = value
    })
    return seen
  }
  return { wait, preview, pass, pending, outcome, now: () => clock }
}

describe('a page whose server is away for a moment', () => {
  test('loads once something listens again, and the message never shows', async () => {
    const { wait, preview, pass, pending } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    expect(wait.silent).toBe(true)
    await pass(2_000)
    // Only the port is asked while it's closed: no load goes out to fail.
    expect(preview.loads).toEqual([])
    expect(preview.asked.length).toBeGreaterThan(0)
    preview.server = 'up'
    await pass(LOOK_MS)
    expect(preview.loads).toHaveLength(1)
    expect(wait.url).toBeNull()
    expect(preview.gaveUp).toEqual([])
    // Done: nothing is left to run.
    expect(pending()).toBe(0)
  })

  test('a server that takes connections and hangs up gets a load at most every LOAD_AGAIN_MS', async () => {
    const { wait, preview, pass } = setup()
    preview.server = 'hangs-up'
    wait.failed(PAGE, 'ERR_EMPTY_RESPONSE')
    await pass(GIVE_UP_MS - 1)
    // Each load hung up on: the next one LOAD_AGAIN_MS after.
    expect(preview.loads.length).toBeLessThanOrEqual(GIVE_UP_MS / LOAD_AGAIN_MS + 1)
    for (const [i, at] of preview.loads.entries())
      if (i > 0) expect(at - preview.loads[i - 1]).toBeGreaterThanOrEqual(LOAD_AGAIN_MS)
    expect(wait.silent).toBe(true)
    preview.server = 'up'
    await pass(LOAD_AGAIN_MS)
    expect(wait.url).toBeNull()
    expect(preview.gaveUp).toEqual([])
  })

  test('a page that takes long to come is waited for, without the message', async () => {
    const { wait, preview, pass } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_RESET')
    await pass(GIVE_UP_MS - 1_000)
    // Back, and compiling the page.
    preview.server = 'holds'
    await pass(LOOK_MS)
    expect(preview.loads).toHaveLength(1)
    await pass(30_000)
    expect(preview.loads).toHaveLength(1)
    expect(preview.gaveUp).toEqual([])
    expect(wait.silent).toBe(true)
    preview.held[0]()
    await pass(0)
    expect(wait.url).toBeNull()
    expect(preview.gaveUp).toEqual([])
  })
})

describe('a server that stays away', () => {
  test('the message shows after about GIVE_UP_MS, once, with the latest failure', async () => {
    const { wait, preview, pass, now } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    await pass(GIVE_UP_MS - 1)
    expect(preview.gaveUp).toEqual([])
    await pass(LOOK_MS)
    expect(preview.gaveUp).toEqual([
      { at: expect.any(Number), url: PAGE, failure: 'ERR_CONNECTION_REFUSED' },
    ])
    expect(preview.gaveUp[0].at).toBeLessThanOrEqual(now())
    expect(preview.gaveUp[0].at).toBeGreaterThanOrEqual(GIVE_UP_MS)
    expect(wait.silent).toBe(false)
    await pass(60_000)
    expect(preview.gaveUp).toHaveLength(1)
  })

  test('the failure it gives up with is the latest one', async () => {
    const { wait, preview, pass } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    await pass(1_000)
    preview.server = 'hangs-up'
    await pass(GIVE_UP_MS)
    expect(preview.gaveUp.map(({ failure }) => failure)).toEqual(['ERR_EMPTY_RESPONSE'])
  })

  test('then looks less often, and loads the page by itself once the app answers', async () => {
    const { wait, preview, pass, pending } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    await pass(GIVE_UP_MS + LOOK_MS)
    expect(preview.gaveUp).toHaveLength(1)
    const before = preview.asked.length
    await pass(10 * SLOW_LOOK_MS)
    expect(preview.asked.length - before).toBe(10)
    // Taken and hung up on: the message stays, nothing says it's loading, and the next load
    // waits longer.
    preview.server = 'hangs-up'
    await pass(SLOW_LOOK_MS)
    expect(preview.loads).toHaveLength(1)
    expect(wait.silent).toBe(false)
    preview.server = 'up'
    await pass(SLOW_LOAD_AGAIN_MS)
    expect(preview.loads).toHaveLength(2)
    expect(preview.loads[1] - preview.loads[0]).toBe(SLOW_LOAD_AGAIN_MS)
    expect(wait.url).toBeNull()
    expect(pending()).toBe(0)
  })

  test("its own load behind the message is known, so it isn't shown as loading", async () => {
    const { wait, preview, pass } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    await pass(GIVE_UP_MS + LOOK_MS)
    preview.server = 'holds'
    await pass(SLOW_LOOK_MS)
    expect(wait.loadingBehind).toBe(true)
    preview.held[0]()
    await pass(0)
    expect(wait.loadingBehind).toBe(false)
  })
})

describe('a page that came without its scripts', () => {
  test('is on its way as if nothing had answered, and loads again once something does', async () => {
    const { wait, preview, pass, pending, outcome } = setup()
    expect(wait.cutShort(PAGE, 'ERR_CONNECTION_REFUSED')).toBe(true)
    expect(wait.silent).toBe(true)
    const ended = outcome()
    await pass(1_000)
    expect(preview.loads).toEqual([])
    preview.server = 'up'
    await pass(LOOK_MS)
    expect(preview.loads).toHaveLength(1)
    expect(ended.value).toBe('shown')
    expect(preview.gaveUp).toEqual([])
    expect(pending()).toBe(0)
  })

  test('loads again once: an app whose script never answers shows as it is', async () => {
    const { wait, preview, pass, pending, outcome } = setup()
    preview.server = 'no-script'
    expect(wait.cutShort(PAGE, 'ERR_EMPTY_RESPONSE')).toBe(true)
    const ended = outcome()
    await pass(60_000)
    expect(preview.loads).toHaveLength(1)
    expect(ended.value).toBe('shown')
    expect(preview.gaveUp).toEqual([])
    expect(pending()).toBe(0)
    // The same the next time it's loaded, whatever address the page gives itself meanwhile.
    expect(wait.cutShort(PAGE, 'ERR_EMPTY_RESPONSE')).toBe(true)
    expect(wait.cutShort(`${PAGE}?visit=2`, 'ERR_EMPTY_RESPONSE')).toBe(false)
  })

  test('says it couldn’t load if the server stays away', async () => {
    const { wait, preview, pass } = setup()
    wait.cutShort(PAGE, 'ERR_CONNECTION_REFUSED')
    await pass(GIVE_UP_MS + LOOK_MS)
    expect(preview.gaveUp).toEqual([
      { at: expect.any(Number), url: PAGE, failure: 'ERR_CONNECTION_REFUSED' },
    ])
  })
})

describe('an address that answers without a page', () => {
  test('is loaded once: the message shows, and nothing asks for the file again', async () => {
    const { wait, preview, pass, pending, outcome } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    const ended = outcome()
    await pass(1_000)
    preview.server = 'no-page'
    await pass(LOOK_MS)
    expect(preview.loads).toHaveLength(1)
    expect(preview.gaveUp).toHaveLength(1)
    // Not that Gui goes on looking, which `gave-up` would say.
    expect(ended.value).toBe('ended')
    expect(wait.url).toBeNull()
    expect(pending()).toBe(0)
    await pass(60_000)
    expect(preview.loads).toHaveLength(1)
  })

  test('is loaded once behind the message too, which stays', async () => {
    const { wait, preview, pass, pending } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    await pass(GIVE_UP_MS + LOOK_MS)
    preview.server = 'no-page'
    await pass(SLOW_LOOK_MS)
    expect(preview.loads).toHaveLength(1)
    expect(preview.gaveUp).toHaveLength(1)
    expect(wait.url).toBeNull()
    expect(pending()).toBe(0)
  })
})

describe('one load at a time', () => {
  test('never two loads at once, and never over a load already on its way', async () => {
    const { wait, preview, pass } = setup()
    preview.server = 'holds'
    wait.failed(PAGE, 'ERR_EMPTY_RESPONSE')
    await pass(60_000)
    expect(preview.loads).toHaveLength(1)
    expect(preview.mostAtOnce).toBe(1)
    preview.held[0]()
    await pass(0)

    // Someone else's load (Try again) on its way: the wait neither loads nor gives up meanwhile.
    preview.server = 'closed'
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    preview.outside = true
    preview.server = 'up'
    await pass(GIVE_UP_MS * 2)
    expect(preview.loads).toHaveLength(1)
    expect(preview.gaveUp).toEqual([])
    preview.outside = false
    await pass(LOOK_MS)
    expect(preview.loads).toHaveLength(2)
    expect(wait.url).toBeNull()
  })
})

describe('what ends a wait', () => {
  test('stop: no timer is left, and an answer that comes after is dropped', async () => {
    const { wait, preview, pass, pending } = setup()
    preview.holdAnswers = true
    preview.server = 'up'
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    await pass(LOOK_MS)
    expect(preview.heldAnswers).toHaveLength(1)
    wait.stop()
    expect(wait.url).toBeNull()
    expect(pending()).toBe(0)
    preview.heldAnswers[0]()
    await pass(GIVE_UP_MS * 2)
    expect(preview.loads).toEqual([])
    expect(preview.gaveUp).toEqual([])
    expect(pending()).toBe(0)
  })

  test('stop during its own load: once that load is over, nothing more', async () => {
    const { wait, preview, pass, pending } = setup()
    preview.server = 'holds'
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    await pass(LOOK_MS)
    expect(preview.loads).toHaveLength(1)
    wait.stop()
    preview.held[0]()
    await pass(GIVE_UP_MS * 2)
    expect(preview.loads).toHaveLength(1)
    expect(preview.gaveUp).toEqual([])
    expect(pending()).toBe(0)
  })

  test('a failure at another address waits for that one instead', async () => {
    const { wait, preview, pass, outcome } = setup()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    const first = outcome()
    await pass(GIVE_UP_MS - 1_000)
    const other = 'http://localhost:5173/about'
    wait.failed(other, 'ERR_CONNECTION_REFUSED')
    await pass(0)
    expect(first.value).toBe('ended')
    expect(wait.url).toBe(other)
    await pass(LOOK_MS)
    expect(preview.lastAsked).toBe(other)
    // A wait of its own, from the start: the first one would have given up by now.
    await pass(GIVE_UP_MS - LOOK_MS - 1)
    expect(preview.gaveUp).toEqual([])
    wait.stop()
  })
})

describe('settled', () => {
  test('says how the wait went, once it knows', async () => {
    const { wait, preview, pass, outcome } = setup()
    expect(await wait.settled()).toBeNull()

    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    const shown = outcome()
    await pass(1_000)
    expect(shown.value).toBeUndefined()
    preview.server = 'up'
    await pass(LOOK_MS)
    expect(shown.value).toBe('shown')

    preview.server = 'closed'
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    const gaveUp = outcome()
    await pass(GIVE_UP_MS + LOOK_MS)
    expect(gaveUp.value).toBe('gave-up')
    // The message shows: any later ask hears so at once, while the wait goes on.
    expect(await wait.settled()).toBe('gave-up')
    expect(wait.url).toBe(PAGE)

    wait.stop()
    wait.failed(PAGE, 'ERR_CONNECTION_REFUSED')
    const ended = outcome()
    wait.stop()
    await pass(0)
    expect(ended.value).toBe('ended')
  })
})

test('nothingAnswered: closed, reset or empty; not an answer that came back wrong', () => {
  for (const failure of [
    'ERR_CONNECTION_REFUSED',
    'ERR_CONNECTION_RESET',
    'ERR_CONNECTION_CLOSED',
    'ERR_CONNECTION_ABORTED',
    'ERR_EMPTY_RESPONSE',
    'ERR_SOCKET_NOT_CONNECTED',
  ])
    expect(nothingAnswered(failure)).toBe(true)
  for (const failure of [
    'ERR_NAME_NOT_RESOLVED',
    'ERR_TIMED_OUT',
    'ERR_CERT_AUTHORITY_INVALID',
    'ERR_INVALID_RESPONSE',
    'ERR_TOO_MANY_REDIRECTS',
    'ERR_ABORTED',
  ])
    expect(nothingAnswered(failure)).toBe(false)
})
