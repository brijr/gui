import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { askAgain, EarlyPage } from '../src/main/early-page'

const APP = 'http://localhost:3000/'
const API = 'http://localhost:4000/'
const settled = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * A preview as Chromium's: one load at a time, and the address that's on its way already isn't
 * loaded again. What a server answers waits until it's shown, asked again or stopped.
 */
function preview() {
  const asked: string[] = []
  const shown: string[] = []
  let way: { url: string; held: boolean } | null = null
  let stops = 0
  const over = () => {
    way = null
    early.stopped()
  }
  const go = (url: string) => {
    way = { url, held: false }
    asked.push(url)
    early.started(url)
  }
  const early: EarlyPage = new EarlyPage({
    load: (url) => {
      if (way?.url !== url) go(url)
    },
    stop: () => {
      stops++
      if (way) over()
    },
  })
  return {
    early,
    asked,
    shown,
    stops: () => stops,
    /** What's on its way: null once everything has come, failed or been stopped. */
    way: () => way?.url ?? null,
    held: () => way?.held ?? false,
    /** The page that's there loads `url` by itself. */
    go,
    /** The server answers the request on its way. */
    answer(status = 200) {
      if (!way) throw new Error('Nothing was asked')
      const { url } = way
      const request = way
      request.held = true
      const show = () => {
        if (way !== request) return
        shown.push(`${status} ${url}`)
        early.came()
        over()
      }
      const again = () => {
        if (way !== request) return
        request.held = false
        asked.push(url)
      }
      if (!early.answered(url, status, { show, again })) show()
    },
    /** The request on its way fails; `stopped` comes a moment later. */
    fail() {
      early.failed(way?.url ?? '')
      return over
    },
    /** What the tab does once Gui knows the address. */
    open(url: string, fine = true) {
      const load = early.take(url, fine)
      if (!load && way?.url !== url) go(url)
      return load
    },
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
  it.answer()
  expect(it.shown).toEqual([])
  expect(it.held()).toBe(true)
  const load = it.open(APP)
  expect(it.shown).toEqual([`200 ${APP}`])
  expect(it.early.unsure).toBe(false)
  expect(await over(load)).toBe(true)
  expect(it.asked).toEqual([APP])
  expect(it.stops()).toBe(0)
})

test('one that is the app before it came shows as it comes, and its load is over then', async () => {
  const it = preview()
  it.early.ask(APP)
  const load = it.open(APP)
  expect(load).not.toBeNull()
  expect(it.early.unsure).toBe(false)
  expect(await over(load)).toBe(false)
  it.answer()
  expect(it.shown).toEqual([`200 ${APP}`])
  expect(await over(load)).toBe(true)
  expect(it.asked).toEqual([APP])
})

test('the app is found before the load says it began', () => {
  const early = new EarlyPage({ load: () => undefined, stop: () => undefined })
  early.ask(APP)
  expect(early.take(APP, true)).not.toBeNull()
})

test('another address than the app never shows, and its load is stopped', () => {
  const it = preview()
  it.early.ask(API)
  it.answer()
  expect(it.open(APP)).toBeNull()
  expect(it.stops()).toBe(1)
  expect(it.way()).toBe(APP)
  expect(it.early.unsure).toBe(false)
  it.answer()
  expect(it.shown).toEqual([`200 ${APP}`])
})

test('a server that stopped takes its page along', () => {
  const it = preview()
  it.early.ask(APP)
  it.answer()
  it.early.drop()
  expect(it.stops()).toBe(1)
  expect(it.way()).toBeNull()
  expect(it.shown).toEqual([])
  // Nothing on its way: nothing of the user's is stopped.
  it.early.drop()
  expect(it.stops()).toBe(1)
})

test('a page on screen is not stopped with the server', () => {
  const it = preview()
  it.early.ask(APP)
  void it.open(APP)
  it.early.drop()
  expect(it.stops()).toBe(0)
})

for (const status of [400, 404, 500]) {
  test(`a ${status} before the app is known never shows: the page is asked for by itself`, async () => {
    const it = preview()
    it.early.ask(APP)
    it.answer(status)
    expect(it.held()).toBe(true)
    // In the same load, which nobody is told is over before it is.
    const load = it.open(APP)
    expect(it.held()).toBe(false)
    expect(it.asked).toEqual([APP, APP])
    expect(it.stops()).toBe(0)
    expect(await over(load)).toBe(false)
    // What it says by itself shows, whatever it is.
    it.answer(status)
    expect(it.shown).toEqual([`${status} ${APP}`])
    expect(await over(load)).toBe(true)
  })

  test(`so does a ${status} after Gui itself got the page, once`, async () => {
    const it = preview()
    it.early.ask(APP)
    const load = it.open(APP)
    it.answer(status)
    expect(it.shown).toEqual([])
    expect(it.asked).toEqual([APP, APP])
    expect(await over(load)).toBe(false)
    it.answer(status)
    expect(it.shown).toEqual([`${status} ${APP}`])
    expect(await over(load)).toBe(true)
  })

  test(`a ${status} at an address Gui got no page from shows as it comes`, async () => {
    const it = preview()
    it.early.ask(APP)
    const load = it.open(APP, false)
    it.answer(status)
    expect(it.shown).toEqual([`${status} ${APP}`])
    expect(it.asked).toEqual([APP])
    expect(await over(load)).toBe(true)
  })
}

test('an error shows as it comes in every load after the first', () => {
  const it = preview()
  it.early.ask(APP)
  void it.open(APP)
  it.answer()
  it.go(APP)
  it.answer(500)
  expect(it.shown).toEqual([`200 ${APP}`, `500 ${APP}`])
})

test('nor is it asked for again when the user went elsewhere and back meanwhile', () => {
  const it = preview()
  it.early.ask(APP)
  void it.open(APP)
  it.go(`${APP}about`)
  it.go(APP)
  it.answer(500)
  expect(it.shown).toEqual([`500 ${APP}`])
})

test('what a taken page sends you on to is not held back', () => {
  const it = preview()
  it.early.ask(APP)
  void it.open(APP)
  let shows = 0
  const answer = { show: () => shows++, again: () => shows-- }
  expect(it.early.answered(APP, 307, answer)).toBe(false)
  expect(it.early.answered(`${APP}login`, 200, answer)).toBe(false)
  // Not even back here, nor when it's an error.
  expect(it.early.answered(APP, 500, answer)).toBe(false)
})

test('an early load that failed is asked for again, even before the preview is told it stopped', () => {
  const it = preview()
  it.early.ask(APP)
  it.fail()
  // Until the app is found nobody hears of it.
  expect(it.early.unsure).toBe(true)
  expect(it.early.take(APP, true)).toBeNull()
  expect(it.early.unsure).toBe(false)
})

test('so is one that stopped without a word', () => {
  const it = preview()
  it.early.ask(APP)
  it.early.stopped()
  expect(it.early.take(APP, true)).toBeNull()
})

test('another load failing is not the early one', () => {
  const it = preview()
  it.early.ask(APP)
  it.early.failed(API)
  expect(it.early.take(APP, true)).not.toBeNull()
})

test('the page of the last run reloading itself is as good, and held back too', () => {
  const it = preview()
  it.early.ask(APP)
  it.answer()
  // Its request takes the place of the one that was held back.
  it.go(APP)
  expect(it.open(APP)).not.toBeNull()
  expect(it.shown).toEqual([])
  it.answer()
  expect(it.shown).toEqual([`200 ${APP}`])
})

test('it is too when the early one failed first', () => {
  const it = preview()
  it.early.ask(APP)
  it.fail()()
  it.go(APP)
  it.answer()
  expect(it.shown).toEqual([])
  expect(it.open(APP)).not.toBeNull()
  expect(it.shown).toEqual([`200 ${APP}`])
})

test('one that goes elsewhere takes its place, and shows as any other', () => {
  const it = preview()
  it.early.ask(APP)
  it.answer()
  it.go(`${APP}about`)
  expect(it.early.unsure).toBe(false)
  it.answer()
  expect(it.shown).toEqual([`200 ${APP}about`])
  expect(it.early.take(APP, true)).toBeNull()
  // Nor is it stopped, on its way or there.
  expect(it.stops()).toBe(0)
})

test('a page a service worker made is asked for again, and that address never early again', () => {
  const it = preview()
  it.early.ask(APP)
  // No request is made for it.
  expect(it.early.came()).toBeNull()
  it.early.stopped()
  expect(it.early.unsure).toBe(true)
  expect(it.early.take(APP, true)).toBeNull()
  it.early.ask(APP)
  expect(it.early.unsure).toBe(false)
  expect(it.asked).toEqual([APP])
  it.early.ask(API)
  expect(it.asked).toEqual([APP, API])
})

test('it is asked for again too when the app is found before its load is over', () => {
  const it = preview()
  it.early.ask(APP)
  it.early.came()
  expect(it.early.take(APP, true)).toBeNull()
})

test('only the early page is held back, and only while it is on its way', () => {
  const it = preview()
  const answer = { show: () => undefined, again: () => undefined }
  it.early.ask(APP)
  expect(it.early.answered(API, 200, answer)).toBe(false)
  it.fail()
  expect(it.early.answered(APP, 200, answer)).toBe(false)
})

test('a form posted to a taken page a service worker made gets its error', () => {
  const it = preview()
  it.early.ask(APP)
  void it.early.take(APP, true)
  it.early.came()
  it.early.stopped()
  it.go(APP)
  it.answer(422)
  expect(it.shown).toEqual([`422 ${APP}`])
  expect(it.asked).toEqual([APP, APP])
})

test('an early page that got into the history is told to the one after it, once', () => {
  const it = preview()
  it.early.ask(API)
  it.fail()()
  void it.open(APP)
  expect(it.early.came()).toBe(API)
  expect(it.early.came()).toBeNull()

  it.early.ask(API)
  it.early.came()
  void it.open(APP)
  expect(it.early.came()).toBe(API)
  expect(it.early.came()).toBeNull()

  // It can fail just as it's let go of.
  it.early.ask(`${API}v1`)
  it.early.drop()
  it.early.failed(`${API}v1`)
  void it.open(APP)
  expect(it.early.came()).toBe(`${API}v1`)
  expect(it.early.came()).toBeNull()

  // The app's own isn't one.
  it.early.ask(APP)
  void it.open(APP)
  expect(it.early.came()).toBeNull()
})

test("one that was held back never got there: that's an earlier page of the user's", () => {
  const it = preview()
  it.early.ask(API)
  it.answer()
  void it.open(APP)
  expect(it.early.came()).toBeNull()
})

test("the app's own page stays behind Back, though it failed", () => {
  const it = preview()
  it.early.ask(APP)
  it.fail()()
  void it.open(APP)
  it.fail()()
  it.go(API)
  expect(it.early.came()).toBeNull()
})

test('an address within a page is not asked for early: it would not load again', () => {
  const it = preview()
  it.early.ask(`${APP}#/start`)
  expect(it.asked).toEqual([])
  expect(it.early.unsure).toBe(false)
})

test('a page is asked for again without sending a form again', async () => {
  const asked: string[] = []
  const server = createServer((request, response) => {
    asked.push(request.method ?? '')
    if (asked.length > 1) return response.end('page')
    const { statusLine, responseHeaders } = askAgain('/')
    const [location = ''] = responseHeaders.location
    response.writeHead(Number(statusLine.split(' ')[1]), { location }).end()
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  try {
    const { port } = server.address() as AddressInfo
    for (const method of ['POST', 'GET']) {
      asked.length = 0
      const answer = await fetch(`http://127.0.0.1:${port}/`, { method })
      expect(await answer.text()).toBe('page')
      expect(asked).toEqual([method, 'GET'])
    }
  } finally {
    server.close()
  }
})

test('a page nobody asked for early is none of its business', () => {
  const it = preview()
  it.go(APP)
  it.answer()
  it.go(APP)
  it.answer(500)
  expect(it.shown).toEqual([`200 ${APP}`, `500 ${APP}`])
  expect(it.early.take(APP, true)).toBeNull()
  expect(it.early.came()).toBeNull()
  it.early.failed(APP)
  it.early.stopped()
  expect(it.early.unsure).toBe(false)
  expect(it.stops()).toBe(0)
})
