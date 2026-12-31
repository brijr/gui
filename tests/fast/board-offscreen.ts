// Run separately so Electron stubs cannot contaminate the rest of the fast suite.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

let readiness: Promise<unknown> | null = null
let failedNavigation = false
/**
 * How a page behaves, by the end of its address. A page that's `stuck` has a script that never
 * ends: nothing it's asked runs. One that's `slow` or `endless` answers as it waits for a file.
 */
const STUCK_LOADING = '/stuck-loading.html'
const STUCK_LOADED = '/stuck-loaded.html'
const SLOW = '/slow.html'
const ENDLESS = '/endless.html'
/** Endless, with nothing drawn yet: it waits for its style. */
const BLANK = '/blank.html'
/** Loaded after longer than a page gets, but not than one that's waited for patiently. */
const LATER = '/later.html'
const LATER_MS = 8800
/** Slow, and its document is replaced while it's asked: that one never answers. */
const REPLACED = '/replaced.html'
/** Slow, and without a main frame for a while. */
const FRAMELESS = '/frameless.html'
/** Loaded, but its picture is empty, or doesn't come before the time is up. */
const EMPTY = '/empty.html'
const LATE = '/late.html'
/** Longer than a page gets to answer, counted from the first time it's asked. */
const SLOW_MS = 4000
const events: string[] = []
/** The size of every picture */
let size = { width: 400, height: 300 }
/** The scale Chromium draws a hidden page at: on Wayland 1, whatever its window was made for */
let drawnAt = 1
const never = new Promise<never>(() => undefined)
class Contents extends EventEmitter {
  url = ''
  /** The address last asked for, loaded or not */
  asked = ''
  loading: Promise<unknown> = Promise.resolve()
  documents = 0
  painting = false
  startPainting() {
    this.painting = true
    events.push('start')
  }
  stopPainting() {
    this.painting = false
    events.push('stop')
  }
  stop() {}
  crashed = false
  async loadURL(url: string) {
    events.push(`load:${url}`)
    if (failedNavigation && url !== 'about:blank') throw new Error('ERR_CONNECTION_REFUSED')
    this.asked = url
    this.documents++
    if ([STUCK_LOADING, ENDLESS, BLANK].some((page) => url.endsWith(page))) this.loading = never
    else if ([SLOW, REPLACED, FRAMELESS].some((page) => url.endsWith(page)))
      this.loading = new Promise((resolve) => setTimeout(resolve, SLOW_MS))
    else if (url.endsWith(LATER))
      this.loading = new Promise((resolve) => setTimeout(resolve, LATER_MS))
    else this.loading = Promise.resolve()
    await this.loading
    this.url = url
  }
  probes = 0
  /** Electron's: throws while there's no frame, and answers during loading. */
  get mainFrame() {
    if (this.asked.endsWith(FRAMELESS) && this.probes++ < 2)
      throw new Error('Render frame was disposed before WebFrameMain could be accessed')
    return {
      frameToken: `document-${this.documents}`,
      executeJavaScript: (script: string): Promise<unknown> => {
        if (script.includes('first-contentful-paint'))
          return Promise.resolve(!this.asked.endsWith(BLANK))
        assert.equal(script, '0')
        if (this.asked.endsWith(REPLACED) && this.probes++ === 0) {
          this.documents++
          return never
        }
        return this.stuck ? never : Promise.resolve(0)
      },
    }
  }
  get stuck() {
    return this.asked.endsWith(STUCK_LOADING) || this.asked.endsWith(STUCK_LOADED)
  }
  /** Electron's: waits until the page has loaded before it runs anything. */
  async executeJavaScript(script: string) {
    await this.loading
    if (this.stuck) return never
    if (script === 'devicePixelRatio') return drawnAt
    assert.ok(script.includes('doc.fonts.ready'))
    assert.ok(script.includes('doc.images'))
    assert.ok(script.includes('requestAnimationFrame'))
    assert.ok(script.includes('frame.contentDocument'))
    return readiness ?? Promise.resolve()
  }
  setZoomFactor(factor: number) {
    events.push(`zoom:${factor}`)
  }
  async executeJavaScriptInIsolatedWorld() {
    return [0, 100]
  }
  debugger = {
    attach() {},
    detach() {},
    isAttached: () => true,
    sendCommand: async (_method: string, { clip }: { clip: unknown }) => {
      events.push(`shot:${JSON.stringify(clip)}`)
      return { data: 'cG5n' }
    },
  }
  async capturePage(area: { width: number; height: number }) {
    events.push('capture')
    events.push(`captured:${area.width}x${area.height}`)
    if (this.asked.endsWith(LATE)) return never
    return { isEmpty: () => this.asked.endsWith(EMPTY), getSize: () => size }
  }
  getURL() {
    return this.url
  }
  setAudioMuted() {}
  webrtcPolicy = ''
  setWebRTCIPHandlingPolicy(policy: string) {
    this.webrtcPolicy = policy
  }
  setWindowOpenHandler() {}
  forcefullyCrashRenderer() {
    this.crashed = true
    events.push('crash')
  }
  isDestroyed() {
    return false
  }
}
class Window {
  static all: Window[] = []
  webContents = new Contents()
  destroyed = false
  options: { webPreferences: Record<string, unknown> }
  constructor(options: { webPreferences: Record<string, unknown> }) {
    this.options = options
    Window.all.push(this)
  }
  setContentSize(width: number, height: number) {
    events.push(`size:${width}x${height}`)
  }
  isDestroyed() {
    return this.destroyed
  }
  destroy() {
    this.destroyed = true
    events.push('destroy')
  }
}
class Session extends EventEmitter {
  partition = ''
  denied = 0
  setPermissionRequestHandler(
    handler: (wc: unknown, p: string, done: (ok: boolean) => void) => void,
  ) {
    handler(null, 'media', (ok) => {
      if (!ok) this.denied++
    })
  }
  setPermissionCheckHandler(handler: () => boolean) {
    if (!handler()) this.denied++
  }
  setDevicePermissionHandler() {}
}
const sessions: Session[] = []
mock.module('electron', () => ({
  BrowserWindow: Window,
  session: {
    fromPartition: (partition: string) => {
      const value = Object.assign(new Session(), { partition })
      sessions.push(value)
      return value
    },
  },
}))
const { OffscreenBoardRenderer } = await import('../../src/main/board-capture-renderer')
const { MissedPictureError, UnresponsiveFrameError } = await import('../../src/main/board-capture')
const { PICTURE_BYTES } = await import('../../src/main/unused-pictures')
const renderer = new OffscreenBoardRenderer(false)
const frame = { id: 'frame', name: 'Frame', x: 0, y: 0, width: 400, height: 300 }
const url = 'http://127.0.0.1:1234/token/frames/frame.html'
const control = new AbortController()
const first = await renderer.render(frame, url, 1, control.signal, 3000)
assert.ok(first)
assert.equal(Window.all.length, 1)
// Frames render apart from the user's previews: in memory, with no dialogs or permissions.
const preferences = Window.all[0].options.webPreferences
assert.equal(preferences.disableDialogs, true)
assert.equal(preferences.partition, undefined)
assert.equal(sessions.length, 1)
assert.equal(preferences.session, sessions[0])
assert.ok(!sessions[0].partition.startsWith('persist:'))
assert.equal(sessions[0].denied, 2)
assert.equal(Window.all[0].webContents.url, 'about:blank')
assert.equal(Window.all[0].webContents.painting, false)
assert.equal(Window.all[0].webContents.webrtcPolicy, 'disable_non_proxied_udp')
assert.ok(Window.all[0].webContents.listenerCount('will-frame-navigate') >= 1)
assert.ok(Window.all[0].webContents.listenerCount('will-redirect') >= 1)
assert.ok(Window.all[0].webContents.listenerCount('select-bluetooth-device') >= 1)
assert.ok(events.indexOf(`load:${url}`) < events.indexOf('capture'))
assert.ok(events.indexOf('capture') < events.indexOf('load:about:blank'))
await renderer.render(frame, url, 1, control.signal, 3000)
assert.equal(Window.all.length, 1, 'Same-scale captures reuse an unloaded worker')
events.length = 0
await renderer.render(frame, url, 2, control.signal, 3000)
assert.equal(Window.all.length, 2)
// A Mac and Windows load the page once, unzoomed, and capture it once.
assert.ok(!events.some((event) => event.startsWith('zoom')))
assert.equal(events.filter((event) => event.startsWith('load:')).length, 2, 'It and the blank page')
// Thumbnails alternate 1× (desktop frames) and 2× (narrower ones): a worker is kept for each.
assert.equal(Window.all[0].destroyed, false, 'A worker is kept for each of two scales')
await renderer.render(frame, url, 1, control.signal, 3000)
assert.equal(Window.all.length, 2, 'Going back to 1× reuses its worker')

failedNavigation = true
const capturesBeforeFailure = events.filter((event) => event === 'capture').length
assert.equal(await renderer.render(frame, url, 2, control.signal, 3000), null)
assert.equal(events.filter((event) => event === 'capture').length, capturesBeforeFailure)
assert.equal(Window.all[1].webContents.url, 'about:blank')
assert.equal(Window.all[1].webContents.painting, false)
failedNavigation = false

readiness = new Promise(() => undefined)
const pending = new AbortController()
const started = renderer.render(frame, url, 2, pending.signal, 3000)
await Promise.resolve()
await Promise.resolve()
pending.abort()
assert.equal(await started, null)
assert.equal(Window.all[1].webContents.url, 'about:blank')
assert.equal(Window.all[1].webContents.painting, false)
readiness = null

// On Wayland a hidden page draws at 1× whatever its window was made for: there it's zoomed, in a
// window that much larger, before its page loads, and captured once.
{
  const own = new OffscreenBoardRenderer(true)
  const told = (run: () => Promise<unknown>) => {
    events.length = 0
    return run().then((result) => {
      assert.ok(result)
      return events.filter((event) => /^(zoom|size|capture|shot|load:http)/.test(event))
    })
  }
  const render = (scale: number) => told(() => own.render(frame, url, scale, control.signal, 3000))
  const sharp = ['size:400x300', 'size:800x600', `load:${url}`, 'capture', 'captured:800x600']
  assert.deepEqual(await render(2), [sharp[0], 'zoom:2', ...sharp.slice(1)])
  assert.equal(Window.all.at(-1)?.options.webPreferences.zoomMode, 'isolated')
  assert.deepEqual(await render(2), sharp, 'The zoom lasts as long as the worker')
  const part = { x: 10, y: 20, width: 30, height: 40 }
  const region = () =>
    told(() => own.region(frame, url, 2, part, 1.5, control.signal, 3000)).then((all) => all.at(-1))
  assert.equal(await region(), 'shot:{"x":20,"y":240,"width":60,"height":80,"scale":1.5}')
  // 1× is what it draws at anyway.
  const plain = ['size:400x300', `load:${url}`, 'capture', 'captured:400x300']
  assert.deepEqual(await render(1), plain)
  own.dispose()
  // Where it draws as asked (X11), nothing is zoomed.
  drawnAt = 2
  const x11 = new OffscreenBoardRenderer(true)
  assert.ok(await x11.render(frame, url, 2, control.signal, 3000))
  events.length = 0
  await x11.render(frame, url, 2, control.signal, 3000)
  assert.ok(events.includes('captured:400x300') && !events.some((e) => /^zoom/.test(e)))
  x11.dispose()
  drawnAt = 1
}

const page = (path: string) => `http://127.0.0.1:1234/token/frames${path}`

// Pictures no longer used are freed once this many bytes were made, before the next one is.
{
  const freed: number[] = []
  let made = 0
  const own = new OffscreenBoardRenderer(false, async () => {
    freed.push(made)
  })
  size = { width: 2880, height: 1800 }
  const each = 2880 * 1800 * 4
  for (; made < 20; made++) assert.ok(await own.render(frame, url, 2, control.signal, 3000))
  const every = Math.ceil(PICTURE_BYTES / each)
  assert.deepEqual(freed, [every, every * 2])
  // An empty one holds nothing.
  const { length } = freed
  for (let i = 0; i < every; i++)
    await assert.rejects(own.render(frame, page(EMPTY), 2, control.signal, 3000))
  assert.equal(freed.length, length)
  size = { width: 400, height: 300 }
  own.dispose()
}

// How long a page gets is on the real clock, so these run side by side, each with its own renderer.
/** Starts a render on a new renderer; its worker is made at once. */
function startFresh(path: string) {
  const own = new OffscreenBoardRenderer(false)
  const before = Window.all.length
  const done = own.render(frame, page(path), 2, control.signal, 3000)
  assert.equal(Window.all.length, before + 1)
  return { own, done, worker: Window.all[before] as Window }
}

// A page whose script never ends is stopped within seconds, not the whole load timeout, and
// the next capture gets a new worker.
async function stopsStuck(path: string) {
  const hungAt = Date.now()
  const { own, done, worker } = startFresh(path)
  await assert.rejects(
    done,
    (error) => error instanceof UnresponsiveFrameError && /didn't respond/.test(error.message),
  )
  assert.ok(Date.now() - hungAt < 6000, `${path} is stopped quickly`)
  assert.equal(worker.webContents.crashed, true)
  assert.equal(worker.destroyed, true)
  const before = Window.all.length
  const next = own.render(frame, url, 2, control.signal, 3000)
  assert.equal(Window.all.length, before + 1, 'A stuck worker is replaced, not reused')
  assert.ok(await next)
  own.dispose()
}

// A page that only waits for a file isn't stuck: it's pictured once it has loaded.
async function picturesSlow(path: string) {
  const { own, done, worker } = startFresh(path)
  assert.ok(await done, `${path} is pictured`)
  assert.equal(worker.webContents.crashed, false)
  assert.equal(worker.webContents.url, 'about:blank')
  own.dispose()
}

// One still waiting for a file when its time is up, and that has drawn, is pictured as it is for
// whoever can do with that, who's told; an export isn't, and one that's still blank isn't.
async function picturesUnfinished(path: string, told: number, patient = false) {
  const own = new OffscreenBoardRenderer(false)
  let unfinished = 0
  const image = await own.render(frame, page(path), 2, control.signal, 3000, {
    patient,
    unfinished: () => {
      unfinished++
    },
  })
  assert.equal(unfinished, told, `${path} is ${told ? '' : 'not '}unfinished`)
  own.dispose()
  return image !== null
}

// One that never finishes loading is given up on, without a word about a script that never
// ends, and its worker, which still answers, is used again.
async function givesUpOnEndless() {
  const { own, done, worker } = startFresh(ENDLESS)
  assert.equal(await done, null)
  assert.equal(worker.webContents.crashed, false)
  assert.equal(worker.destroyed, false)
  const before = Window.all.length
  const next = own.render(frame, url, 2, control.signal, 3000)
  assert.equal(Window.all.length, before, 'A worker that answers is kept')
  assert.ok(await next)
  own.dispose()
}

// A page that's there but whose picture doesn't come says so, and its worker is used again. One
// abandoned meanwhile is just that.
async function missesPicture(path: string) {
  const { own, done } = startFresh(path)
  await assert.rejects(done, (error) => error instanceof MissedPictureError, path)
  const before = Window.all.length
  assert.ok(await own.render(frame, url, 2, control.signal, 3000))
  assert.equal(Window.all.length, before, 'A worker that answers is kept')
  const abandoned = new AbortController()
  const late = own.render(frame, page(LATE), 2, abandoned.signal, 3000)
  setTimeout(() => abandoned.abort(), 500)
  assert.equal(await late, null)
  own.dispose()
}

await Promise.all([
  stopsStuck(STUCK_LOADING),
  stopsStuck(STUCK_LOADED),
  picturesSlow(SLOW),
  picturesSlow(REPLACED),
  picturesSlow(FRAMELESS),
  givesUpOnEndless(),
  picturesUnfinished(ENDLESS, 1).then((pictured) => assert.ok(pictured, 'As it is')),
  picturesUnfinished(LATER, 1).then((pictured) => assert.ok(pictured, 'Not waited for')),
  picturesUnfinished(LATER, 0, true).then((pictured) => assert.ok(pictured, 'Waited for')),
  picturesUnfinished(BLANK, 0).then((pictured) => assert.ok(!pictured, 'Nothing drawn')),
  picturesUnfinished(SLOW, 0).then((pictured) => assert.ok(pictured, 'Whole')),
  missesPicture(EMPTY),
  missesPicture(LATE),
])

// A third scale (an export at another) takes the place of the one used longest ago.
await renderer.render(frame, url, 3, control.signal, 3000)
assert.equal(
  Window.all.filter((window) => !window.destroyed).length,
  2,
  'Changing scale does not accumulate idle windows',
)
renderer.dispose()
assert.ok(Window.all.every((window) => window.destroyed))
assert.equal(await renderer.render(frame, url, 1, control.signal, 3000), null)
assert.equal(sessions.length, 1, 'One capture session, locked down once')
console.log(
  'Offscreen readiness, unload, painting, reuse, scale, hangs, slow pages, and cancellation passed.',
)
