import { expect, test } from 'bun:test'
import { EarlyPage } from '../src/main/early-page'

const APP = 'http://localhost:3000/'
const API = 'http://localhost:4000/'
const settled = () => new Promise<void>((resolve) => setImmediate(resolve))

/** A preview whose loads go as the test says; a load that begins is told of, as Electron does. */
function preview() {
  const loads: string[] = []
  let stops = 0
  let shown = 0
  const early = new EarlyPage({
    load: (url) => {
      loads.push(url)
      early.started(url)
    },
    stop: () => {
      stops++
      early.stopped()
    },
  })
  return {
    early,
    loads,
    stops: () => stops,
    shown: () => shown,
    /** Its server answers at `url`; whether the page may show at once. */
    answer: (url = APP, status = 200) => !early.answered(url, status, () => shown++),
  }
}

/** Whether `load` has settled. */
async function over(load: Promise<void> | null) {
  let done = false
  void load?.then(() => {
    done = true
  })
  await settled()
  return done
}

test('a page that came early shows once it is the app, asked for once', async () => {
  const it = preview()
  it.early.ask(APP)
  expect(it.early.unsure).toBe(true)
  expect(it.answer()).toBe(false)
  expect(it.shown()).toBe(0)
  const load = it.early.take(APP)
  expect(it.shown()).toBe(1)
  expect(it.early.unsure).toBe(false)
  it.early.came()
  expect(await over(load)).toBe(false)
  it.early.stopped()
  expect(await over(load)).toBe(true)
  expect(it.loads).toEqual([APP])
  expect(it.stops()).toBe(0)
  // What it says from now on is none of this one's business.
  expect(it.answer(APP, 500)).toBe(true)
  expect(it.loads).toEqual([APP])
})

test('the app is found before the load says it began', () => {
  const loads: string[] = []
  const early = new EarlyPage({ load: (url) => loads.push(url), stop: () => undefined })
  early.ask(APP)
  expect(early.take(APP)).not.toBeNull()
  expect(loads).toEqual([APP])
})

test('one that is the app before it came shows as it comes', async () => {
  const it = preview()
  it.early.ask(APP)
  const load = it.early.take(APP)
  expect(load).not.toBeNull()
  expect(it.early.unsure).toBe(false)
  expect(it.answer()).toBe(true)
  // Nor is anything the page does later held back.
  it.early.started(APP)
  expect(it.answer(APP, 500)).toBe(true)
  it.early.stopped()
  expect(await over(load)).toBe(true)
  expect(it.loads).toEqual([APP])
})

test('another address than the app never shows, and its load is stopped', () => {
  const it = preview()
  it.early.ask(API)
  expect(it.answer(API)).toBe(false)
  expect(it.early.take(APP)).toBeNull()
  expect(it.stops()).toBe(1)
  expect(it.shown()).toBe(0)
  expect(it.early.unsure).toBe(false)
})

test('a server that stopped takes its page along', () => {
  const it = preview()
  it.early.ask(APP)
  it.answer()
  it.early.drop()
  expect(it.stops()).toBe(1)
  expect(it.shown()).toBe(0)
  expect(it.early.take(APP)).toBeNull()
  // Nothing on its way: nothing of the user's is stopped.
  it.early.drop()
  expect(it.stops()).toBe(1)
})

test('a page on screen is not stopped with the server', () => {
  const it = preview()
  it.early.ask(APP)
  it.early.take(APP)
  it.early.drop()
  expect(it.stops()).toBe(0)
})

test('an early load that failed is asked for again', () => {
  const it = preview()
  it.early.ask(APP)
  it.early.stopped()
  // Until the app is found nobody hears of it.
  expect(it.early.unsure).toBe(true)
  expect(it.early.take(APP)).toBeNull()
  expect(it.early.unsure).toBe(false)
})

test('the page of the last run reloading itself is as good, and held back too', () => {
  const it = preview()
  it.early.ask(APP)
  it.answer()
  // Its request takes the place of the one that was held back.
  it.early.started(APP)
  expect(it.early.take(APP)).not.toBeNull()
  expect(it.shown()).toBe(0)
  expect(it.answer()).toBe(true)
  expect(it.loads).toEqual([APP])
})

test('it is too when the early one failed first', () => {
  const it = preview()
  it.early.ask(APP)
  it.early.stopped()
  it.early.started(APP)
  expect(it.answer()).toBe(false)
  expect(it.early.take(APP)).not.toBeNull()
  expect(it.shown()).toBe(1)
})

test('one that goes elsewhere takes its place, and shows as any other', () => {
  const it = preview()
  it.early.ask(APP)
  it.answer()
  it.early.started(`${APP}about`)
  expect(it.early.unsure).toBe(false)
  expect(it.answer(`${APP}about`)).toBe(true)
  expect(it.early.take(APP)).toBeNull()
  expect(it.shown()).toBe(0)
  // Nor is it stopped, on its way or there.
  expect(it.stops()).toBe(0)
})

test('so does one that goes elsewhere after the early one failed', () => {
  const it = preview()
  it.early.ask(APP)
  it.early.stopped()
  it.early.started(`${APP}about`)
  expect(it.early.unsure).toBe(false)
})

test('a page that came without being held back is asked for again', () => {
  const it = preview()
  it.early.ask(APP)
  // As a service worker's does, which no request is made for.
  it.early.came()
  expect(it.early.unsure).toBe(true)
  expect(it.answer()).toBe(true)
  expect(it.early.take(APP)).toBeNull()
})

test('an error that came early never shows: the page is asked for by itself', () => {
  const it = preview()
  it.early.ask(APP)
  expect(it.answer(APP, 500)).toBe(false)
  expect(it.early.take(APP)).toBeNull()
  expect(it.shown()).toBe(0)
})

test('nor does one that comes once it is the app, and its load goes on with the next', async () => {
  const it = preview()
  it.early.ask(APP)
  const load = it.early.take(APP)
  expect(it.answer(APP, 400)).toBe(false)
  expect(it.loads).toEqual([APP, APP])
  expect(await over(load)).toBe(false)
  // What it says by itself shows, whatever it is.
  expect(it.answer(APP, 500)).toBe(true)
  it.early.stopped()
  expect(await over(load)).toBe(true)
  expect(it.shown()).toBe(0)
})

test('what the page sends you on to is not held back once it shows', () => {
  const it = preview()
  it.early.ask(APP)
  expect(it.answer(APP, 307)).toBe(false)
  expect(it.early.take(APP)).not.toBeNull()
  expect(it.shown()).toBe(1)
  expect(it.answer(`${APP}login`, 200)).toBe(true)
  // Not even back here.
  expect(it.answer(APP, 500)).toBe(true)
})

test('asked for again while it is on its way, the page is loaded anew', () => {
  const it = preview()
  it.early.ask(APP)
  it.early.take(APP)
  expect(it.early.take(APP)).toBeNull()
  expect(it.stops()).toBe(0)
})

test('a page nobody asked for early is none of its business', () => {
  const it = preview()
  it.early.started(APP)
  expect(it.answer()).toBe(true)
  expect(it.early.take(APP)).toBeNull()
  it.early.came()
  it.early.stopped()
  expect(it.early.unsure).toBe(false)
  expect(it.stops()).toBe(0)
  it.early.ask(APP)
  expect(it.answer(API)).toBe(true)
})
