import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { LATE_PARTS_MS, PageArrival } from '../src/main/page-arrival'

// How long Gui waits for a page with a part that may never load, on a clock of the test's own.

/** A view whose page does what Chromium's events say, step by step. */
class View extends EventEmitter {
  loading = false
  destroyed = false
  isLoading = () => this.loading
  isDestroyed = () => this.destroyed
  /** A new page is asked for: nothing of it has come yet */
  start() {
    this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    if (!this.loading) this.emit('did-start-loading')
    this.loading = true
  }
  commit = () => this.emit('did-navigate')
  parsed = () => this.emit('dom-ready')
  finish() {
    this.loading = false
    this.emit('did-stop-loading')
  }
}

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

/** Lets `ms` go by, and everything that was waiting for it run. */
async function pass(ms: number) {
  for (let gone = 0; gone < ms; gone += 50) {
    jest.advanceTimersByTime(50)
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
}

function setUp({ draws = true, scripts = true }: { draws?: boolean; scripts?: boolean } = {}) {
  const view = new View()
  const page = { draws, scripts, asked: 0, askedScripts: 0 }
  const arrival = new PageArrival(
    view as never,
    async () => {
      page.askedScripts++
      return page.scripts
    },
    async () => {
      page.asked++
      return page.draws
    },
  )
  /** Waits as the tools do: until the page stops loading, for 30 s */
  const wait = (next?: () => void) => {
    const state = { over: false }
    const load = () =>
      new Promise<void>((resolve) => {
        view.once('did-stop-loading', resolve)
        next?.()
      })
    const waiting = next ? arrival.next(load, 30_000) : arrival.orLate(load(), 30_000)
    void waiting.then(() => {
      state.over = true
    })
    return state
  }
  return { view, page, arrival, wait }
}

test('a part that never answers is waited for once, and then not again', async () => {
  const { view, page, arrival, wait } = setUp()
  const first = wait(() => view.start())
  await pass(200)
  view.commit()
  view.parsed()
  await pass(LATE_PARTS_MS - 200)
  expect(first.over).toBe(false)
  expect(arrival.unfinished).toBe(false)
  await pass(400)
  expect(first.over).toBe(true)
  expect(arrival.unfinished).toBe(true)
  // The next calls find it arrived, without waiting or asking the page.
  expect(arrival.late).toBe(true)
  expect(page.asked).toBe(1)
})

test('a page that finishes is waited for to its end, and nothing is asked of it', async () => {
  const { view, page, arrival, wait } = setUp()
  const waiting = wait(() => view.start())
  view.commit()
  view.parsed()
  await pass(LATE_PARTS_MS - 500)
  expect(waiting.over).toBe(false)
  view.finish()
  await pass(50)
  expect(waiting.over).toBe(true)
  expect(page.asked).toBe(0)
  expect(arrival.unfinished).toBe(false)
})

test('a server that has not answered, or is still sending its HTML, is waited for as before', async () => {
  const { view, arrival, wait } = setUp()
  const waiting = wait(() => view.start())
  await pass(12_000)
  expect(waiting.over).toBe(false)
  view.commit()
  await pass(12_000)
  expect(waiting.over).toBe(false)
  expect(arrival.late).toBe(false)
  view.finish()
  await pass(50)
  expect(waiting.over).toBe(true)
})

describe('the page before is never taken for the next one', () => {
  /** A page there but for its late parts */
  async function arrived() {
    const set = setUp()
    set.view.start()
    set.view.commit()
    set.view.parsed()
    const { over } = set.wait()
    expect(over).toBe(false)
    await pass(LATE_PARTS_MS + 200)
    expect(set.arrival.late).toBe(true)
    return set
  }

  test('once a reload is asked for, before Chromium says it started', async () => {
    const { view, arrival, wait } = await arrived()
    const waiting = wait(() => undefined)
    await pass(LATE_PARTS_MS * 2)
    expect(arrival.late).toBe(false)
    expect(waiting.over).toBe(false)
    view.start()
    view.commit()
    view.parsed()
    await pass(LATE_PARTS_MS + 200)
    expect(waiting.over).toBe(true)
  })

  test('as the page reloads itself (the dev server’s full reload)', async () => {
    const { view, arrival } = await arrived()
    view.start()
    expect(arrival.late).toBe(false)
    expect(arrival.unfinished).toBe(false)
    await pass(LATE_PARTS_MS * 2)
    expect(arrival.late).toBe(false)
  })

  test('when its HTML ends only after the next page was asked for', async () => {
    const { view, wait } = setUp()
    view.start()
    view.commit()
    const waiting = wait(() => view.start())
    view.parsed()
    await pass(LATE_PARTS_MS * 2)
    expect(waiting.over).toBe(false)
  })

  test('a reload while its late parts are waited for starts the wait over', async () => {
    const { view, page, wait } = setUp()
    const waiting = wait(() => view.start())
    view.commit()
    view.parsed()
    await pass(LATE_PARTS_MS - 500)
    view.start()
    await pass(1000)
    view.commit()
    view.parsed()
    await pass(LATE_PARTS_MS - 500)
    expect(waiting.over).toBe(false)
    expect(page.asked).toBe(0)
    await pass(700)
    expect(waiting.over).toBe(true)
  })

  test('nor is one that asked to be drawn as the next began', async () => {
    const view = new View()
    let answer = (_draws: boolean) => {}
    const arrival = new PageArrival(
      view as never,
      async () => true,
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    let over = false
    view.start()
    view.commit()
    view.parsed()
    void arrival.orLate(new Promise(() => {}), 30_000).then(() => {
      over = true
    })
    await pass(LATE_PARTS_MS + 200)
    view.start()
    view.commit()
    answer(true)
    await pass(1000)
    expect(over).toBe(false)
    expect(arrival.unfinished).toBe(false)
  })
})

test('an error page or a crashed one never counts as arrived', async () => {
  const { view, arrival } = setUp()
  // Chromium says a failed load's error page is ready, but never that it was navigated to.
  view.start()
  view.parsed()
  void arrival.orLate(new Promise(() => {}), 30_000)
  await pass(LATE_PARTS_MS * 2)
  expect(arrival.late).toBe(false)
  view.start()
  view.commit()
  view.parsed()
  view.emit('render-process-gone')
  await pass(LATE_PARTS_MS * 2)
  expect(arrival.late).toBe(false)
})

test('a page held blank by a stylesheet goes on being waited for until it draws', async () => {
  const { view, page, arrival, wait } = setUp({ draws: false })
  const waiting = wait(() => view.start())
  view.commit()
  view.parsed()
  await pass(LATE_PARTS_MS + 3000)
  expect(waiting.over).toBe(false)
  expect(page.asked).toBeGreaterThan(1)
  expect(arrival.unfinished).toBe(false)
  page.draws = true
  await pass(300)
  expect(waiting.over).toBe(true)
})

// Next.js sends its scripts `async`: the HTML is all in, and what they build isn't there yet.
test('a page whose own script is still to come is waited for, blank or a spinner as it is', async () => {
  const { view, page, arrival, wait } = setUp({ scripts: false })
  const waiting = wait(() => view.start())
  view.commit()
  view.parsed()
  await pass(LATE_PARTS_MS * 2 + 500)
  expect(waiting.over).toBe(false)
  expect(arrival.unfinished).toBe(false)
  expect(page.asked).toBe(0)
  // Asked again only as its time is up again, not at each look.
  expect(page.askedScripts).toBe(2)
  // It came, and then an image that never answers: that has as long again, and no longer.
  page.scripts = true
  await pass(LATE_PARTS_MS - 1000)
  expect(waiting.over).toBe(false)
  await pass(1000)
  expect(waiting.over).toBe(true)
  expect(arrival.unfinished).toBe(true)
})

test('asking for its scripts never counts for the page after, asked for meanwhile', async () => {
  const view = new View()
  let answer: ((came: boolean) => void) | null = null
  const arrival = new PageArrival(
    view as never,
    async () => answer !== null || new Promise<boolean>((resolve) => (answer = resolve)),
    async () => true,
  )
  view.start()
  view.commit()
  view.parsed()
  void arrival.orLate(new Promise(() => {}), 60_000)
  await pass(LATE_PARTS_MS + 200)
  // The next page is asked for, and Chromium hasn't said it started: the old one is over.
  void arrival.next(() => new Promise(() => {}), 60_000)
  ;(answer as unknown as (came: boolean) => void)(false)
  await pass(LATE_PARTS_MS * 2)
  expect(arrival.late).toBe(false)
})

test('what a page starts to load later gets as long again: an embed, or a router’s next page', async () => {
  const { view, arrival, wait } = setUp()
  view.start()
  view.commit()
  view.parsed()
  wait()
  await pass(LATE_PARTS_MS + 200)
  for (const event of [
    { isMainFrame: false, isSameDocument: false },
    { isMainFrame: true, isSameDocument: true },
  ]) {
    expect(arrival.late).toBe(true)
    view.emit('did-start-navigation', event)
    expect(arrival.late).toBe(false)
    const waiting = wait()
    await pass(LATE_PARTS_MS - 300)
    expect(waiting.over).toBe(false)
    await pass(500)
    expect(waiting.over).toBe(true)
  }
  // Loaded to its end, then loading again.
  view.finish()
  await pass(LATE_PARTS_MS)
  view.loading = true
  view.emit('did-start-loading')
  expect(arrival.late).toBe(false)
})

test('a closed tab ends the wait, and nothing listens to it after', async () => {
  const { view, arrival, wait } = setUp()
  view.start()
  view.commit()
  view.parsed()
  wait()
  await pass(LATE_PARTS_MS + 200)
  view.destroyed = true
  expect(arrival.unfinished).toBe(false)
  view.destroyed = false
  arrival.dispose()
  expect(arrival.late).toBe(false)
  for (const event of ['did-start-navigation', 'did-start-loading', 'did-navigate', 'dom-ready'])
    expect(view.listenerCount(event)).toBe(0)
})

test('it stops looking after the time given, and with the load', async () => {
  const { view, page, arrival, wait } = setUp({ draws: false })
  view.start()
  view.commit()
  view.parsed()
  void arrival.orLate(new Promise(() => {}), LATE_PARTS_MS + 1000)
  await pass(LATE_PARTS_MS + 1500)
  const asked = page.asked
  await pass(3000)
  expect(page.asked).toBe(asked)
  wait()
  await pass(300)
  view.finish()
  await pass(300)
  const after = page.asked
  await pass(3000)
  expect(page.asked).toBe(after)
})
