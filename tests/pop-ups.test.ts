import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { ELECTRON_EXPORTS } from './electron-stand-in'

const APP = 'http://localhost:5173'
const isApp = (origin: string) => origin === APP
const AREA = { x: 0, y: 25, width: 1440, height: 875 }
const GUI = { x: 100, y: 100, width: 1200, height: 700 }

let nextId = 100
class Page extends EventEmitter {
  id = nextId++
  gone = false
  isDestroyed = () => this.gone
  session = new EventEmitter()
  mainFrame = { origin: APP, url: 'about:blank', framesInSubtree: [] as unknown[] }
  opens: ((asked: { url: string }) => { action: string }) | null = null
  setWindowOpenHandler(handler: typeof this.opens) {
    this.opens = handler
  }
  at(origin: string, url = `${origin}/`) {
    this.mainFrame = { ...this.mainFrame, origin, url }
    this.emit('did-navigate')
  }
}

class Win extends EventEmitter {
  static made: Win[] = []
  static focused: unknown = null
  static getFocusedWindow = () => Win.focused
  static getAllWindows = () => Win.made
  webContents: Page
  title = ''
  loaded: string[] = []
  destroyed = false
  parent: unknown
  shown: 'front' | 'behind' | null = null
  constructor(readonly options: Record<string, unknown> = {}) {
    super()
    this.webContents = (options.webContents as Page) ?? new Page()
    this.parent = options.parent
    Win.made.push(this)
  }
  getBounds = () => GUI
  setTitle = (title: string) => (this.title = title)
  setParentWindow = (parent: unknown) => (this.parent = parent)
  isVisible = () => this.shown !== null
  isDestroyed = () => this.destroyed
  show = () => {
    this.shown = 'front'
  }
  showInactive = () => {
    this.shown = 'behind'
  }
  hide = () => {
    this.shown = null
  }
  loadURL = async (url: string) => void this.loaded.push(url)
  destroy = () => {
    this.destroyed = true
    this.emit('closed')
  }
}

mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  BrowserWindow: Win,
  screen: { getDisplayMatching: () => ({ workArea: AREA }) },
}))
const { isPopUp, MAX_POP_UPS, MAX_TITLE, ownWindows, PopUps, popUpBounds, popUpTitle, wantsPopUp } =
  await import('../src/main/pop-ups')
afterAll(() => {
  mock.module('electron', () => ELECTRON_EXPORTS)
})

describe('what gets a window', () => {
  const asks = (url: string, features = '', disposition = 'foreground-tab') =>
    wantsPopUp({ url, features, disposition: disposition as 'new-window' }, isApp)

  test('a sign-in asked for as a pop-up, elsewhere or in the app itself', () => {
    expect(asks('https://accounts.example/o', 'width=500,height=600', 'new-window')).toBe(true)
    expect(asks(`${APP}/auth/google`, 'popup', 'new-window')).toBe(true)
    expect(asks('https://accounts.example/o', 'width=5,noopener=0', 'new-window')).toBe(true)
  })

  test('an empty page the app fills itself, with a size or without', () => {
    expect(asks('about:blank', 'left=1,width=400', 'new-window')).toBe(true)
    expect(asks('about:blank')).toBe(true)
    expect(asks('')).toBe(true)
  })

  test('a file the app made, by a link too', () => {
    expect(asks(`blob:${APP}/0a1b`)).toBe(true)
    expect(asks(`blob:${APP}/0a1b`, 'noopener')).toBe(true)
    expect(asks('blob:https://ads.example/0a1b')).toBe(false)
    expect(asks('blob:null/0a1b')).toBe(false)
  })

  test('not a link, an address alone, or ⇧ held over a link', () => {
    expect(asks('https://example.com/')).toBe(false)
    expect(asks(`${APP}/about`)).toBe(false)
    expect(asks('https://example.com/', '', 'new-window')).toBe(false)
    expect(asks('https://example.com/', '', 'background-tab')).toBe(false)
    expect(asks('https://example.com/', 'toolbar=yes')).toBe(false)
  })

  test('not one that can’t answer the page', () => {
    for (const features of ['noopener,width=5', 'width=5, NoReferrer', 'width=5,noopener=yes']) {
      expect(asks('https://example.com/', features, 'new-window')).toBe(false)
      expect(asks('about:blank', features, 'new-window')).toBe(false)
    }
  })

  test('nothing but the web', () => {
    for (const url of [
      'file:///etc/hosts',
      'gui-recording://clip/video.webm',
      'mailto:a@example.com',
      'zoommtg://join',
      'data:text/html,hi',
      'javascript:alert(1)',
      'about:settings',
      'chrome://gpu',
      'view-source:https://example.com',
    ])
      expect(asks(url, 'width=400', 'new-window')).toBe(false)
  })
})

describe('the title bar', () => {
  test('says whose page it is, and when it isn’t https', () => {
    expect(popUpTitle('https://accounts.example')).toBe('accounts.example')
    expect(popUpTitle('https://accounts.example:8443')).toBe('accounts.example:8443')
    expect(popUpTitle('http://accounts.example')).toBe('http://accounts.example')
  })

  test('keeps the end of a long name, which says who it belongs to', () => {
    const title = popUpTitle(`https://accounts.google.com.${'a'.repeat(60)}.evil.example`)
    expect(title).toHaveLength(MAX_TITLE)
    expect(title).toStartWith('…')
    expect(title).toEndWith('.evil.example')
    expect(title).not.toContain('google')
    const fits = `${'a'.repeat(MAX_TITLE - 4)}.dev`
    expect(popUpTitle(`https://${fits}`)).toBe(fits)
    expect(popUpTitle(`https://a${fits}`)).toHaveLength(MAX_TITLE)
    expect(popUpTitle(`https://a${fits}`)).toStartWith('…')
  })
})

describe('size and place', () => {
  test('as asked, in the middle of Gui', () => {
    expect(popUpBounds({ width: 500, height: 600 }, GUI, AREA)).toEqual({
      x: 450,
      y: 150,
      width: 500,
      height: 600,
    })
  })

  test('never too small to read its address, or larger than the screen', () => {
    const small = popUpBounds({ width: 1, height: 1 }, GUI, AREA)
    expect([small.width, small.height]).toEqual([440, 320])
    expect(popUpBounds({ width: 9999, height: 9999 }, GUI, AREA)).toEqual(AREA)
  })

  test('on the screen though Gui hangs over its edge, and usual without a size', () => {
    const edge = popUpBounds({}, { x: -900, y: 800, width: 1000, height: 700 }, AREA)
    expect(edge).toEqual({ x: 0, y: 200, width: 900, height: 700 })
    expect(popUpBounds({ width: Number.NaN }, GUI, AREA).width).toBe(900)
  })
})

describe('the windows of a project', () => {
  let popUps: InstanceType<typeof PopUps>
  const gui = new Win() as never
  beforeEach(() => {
    popUps = new PopUps()
    Win.focused = gui
  })
  const open = (options: object = {}, { url = 'https://accounts.example/', seen = true } = {}) => {
    const answer = popUps.open(url, gui, seen)
    const page = new Page()
    answer.createWindow?.({ webContents: page, ...options } as never)
    return { answer, page, win: Win.made.at(-1) as Win }
  }
  /** Whether the page's own doing (`event`) was stopped. */
  const stopped = (page: Page, event: string, details: object = {}) => {
    const preventDefault = mock()
    page.emit(event, { preventDefault, ...details })
    return preventDefault.mock.calls.length > 0
  }

  test('get none of Gui’s code, and nothing of what the page says but a size', () => {
    const { answer, page, win } = open({
      width: 500,
      height: 400,
      x: -5000,
      y: -5000,
      title: 'accounts.google.com',
      frame: false,
      opacity: 0.01,
      alwaysOnTop: true,
      webPreferences: { preload: '/evil.js' },
    })
    expect(answer.overrideBrowserWindowOptions?.webPreferences).toMatchObject({
      preload: undefined,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      zoomFactor: 1,
      javascript: true,
    })
    expect(win.webContents).toBe(page)
    expect(win.options).toMatchObject({ width: 500, height: 400, x: 450, y: 250, parent: gui })
    for (const name of ['title', 'frame', 'opacity', 'alwaysOnTop', 'webPreferences'])
      expect(win.options).not.toHaveProperty(name)
    expect(isPopUp(page as unknown as WebContents)).toBe(true)
    expect(isPopUp(new Page() as unknown as WebContents)).toBe(false)
  })

  test('are titled by Gui, from the page that’s really there', () => {
    const { page, win } = open()
    expect(win.title).toBe(APP)
    page.at('https://accounts.example')
    expect(win.title).toBe('accounts.example')
    const preventDefault = mock()
    win.emit('page-title-updated', { preventDefault })
    expect(preventDefault).toHaveBeenCalled()
    page.at('null', 'https://shut-in.example/x')
    expect(win.title).toBe('shut-in.example')
    page.emit('did-fail-load', {}, -3, '', 'https://gone.example/', true)
    page.emit('did-fail-load', {}, -105, '', 'https://ad.example/', false)
    expect(win.title).toBe('shut-in.example')
    page.emit('did-fail-load', {}, -105, '', 'https://gone.example/', true)
    expect(win.title).toBe('Can’t open gone.example')
  })

  test('go on the web and to the app’s files, open nothing, and can’t shrink or stay', () => {
    const { page } = open()
    expect(page.opens?.({ url: 'https://example.com' })).toEqual({ action: 'deny' })
    const goes = (url: string, isMainFrame = true) =>
      !stopped(page, 'will-frame-navigate', { url, isMainFrame })
    expect(goes('https://example.com/')).toBe(true)
    expect(goes(`blob:${APP}/1`)).toBe(true)
    expect(goes(`blob:${APP}/1`, false)).toBe(false)
    expect(goes('about:blank')).toBe(true)
    for (const url of ['file:///etc/hosts', 'zoommtg://join', 'gui-recording://clip/a.webm'])
      expect([goes(url), stopped(page, 'will-redirect', { url })]).toEqual([false, true])
    expect(stopped(page, 'will-redirect', { url: 'https://example.com/' })).toBe(false)
    expect(stopped(page, 'content-bounds-updated')).toBe(true)
    expect(stopped(page, 'will-prevent-unload')).toBe(true)
  })

  test('a link’s page is loaded here, without Gui’s code', () => {
    const url = `blob:${APP}/1`
    const { win } = open({ webContents: undefined }, { url })
    expect(win.loaded).toEqual([url])
    expect(win.options.webPreferences).toMatchObject({ preload: undefined, sandbox: true })
    expect(open().win.loaded).toEqual([])
  })

  test('take the keyboard only from Gui, and stay unseen with their tab', () => {
    expect(open().win.shown).toBe('front')
    Win.focused = null
    expect(open().win.shown).toBe('behind')
    const { win } = open({}, { seen: false })
    expect(win.shown).toBeNull()
    const other = new Win()
    popUps.show(other as never)
    expect([win.shown, win.parent]).toEqual(['behind', other])
    popUps.hide()
    expect([win.shown, win.parent]).toEqual([null, null])
  })

  test('are few, and gone with the project', () => {
    const wins = Array.from({ length: MAX_POP_UPS }, () => open().win)
    expect(popUps.full).toBe(true)
    wins[0]?.destroy()
    expect(popUps.full).toBe(false)
    const id = wins[1]?.webContents.id ?? 0
    expect([popUps.has(id), popUps.has(1)]).toEqual([true, false])
    popUps.close()
    expect(wins.every((win) => win.destroyed)).toBe(true)
    expect([popUps.has(id), popUps.full]).toEqual([false, true])
  })

  test('aren’t Gui’s own, and hear nothing of what it tells those', () => {
    const { win } = open()
    const settings = new Win() as never
    expect(ownWindows()).toContain(gui)
    expect(ownWindows()).toContain(settings)
    expect(ownWindows()).not.toContain(win as never)
    // Its page can go a moment before it does.
    Object.assign(win, { webContents: undefined })
    expect(ownWindows()).not.toContain(win as never)
  })

  test('name every frame in them, for a name that’s someone else’s now', () => {
    const { page } = open()
    const inner = { url: 'https://myapp.test/' }
    page.mainFrame.framesInSubtree = [inner]
    expect(popUps.frames()).toEqual([page.mainFrame, inner] as never)
    // Closing itself, the page is gone a moment before the window: Electron throws on a look at it.
    page.gone = true
    expect([popUps.frames(), popUps.has(page.id)]).toEqual([[], false])
  })

  test('close with a crash, or once the file they were opened for is saved', () => {
    const crashed = open()
    crashed.page.emit('render-process-gone')
    expect(crashed.win.destroyed).toBe(true)

    const saves = (win: Win, page: Page, from = page) => {
      const item = new EventEmitter()
      win.webContents.session.emit('will-download', {}, item, from)
      expect(win.destroyed).toBe(false)
      item.emit('done')
      return win.destroyed
    }
    const other = open()
    expect(saves(other.win, other.page, new Page())).toBe(false)
    expect(saves(other.win, other.page)).toBe(true)
    expect(other.page.session.listenerCount('will-download')).toBe(0)
    const report = open()
    report.page.at(APP)
    expect(saves(report.win, report.page)).toBe(false)
  })
})

test('a project’s end closes its windows', async () => {
  const { ProjectResources } = await import('../src/main/project-resources')
  const resources = new ProjectResources({ release: () => {}, retire: () => {} })
  const close = spyOn(resources.popUps, 'close')
  await resources.dispose()
  expect(close).toHaveBeenCalledTimes(1)
})
