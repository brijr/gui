import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import type { BrowserWindow } from 'electron'
import {
  keepOnScreen,
  PICTURE_MS,
  smallestWindow,
  whenPictured,
} from '../src/main/window-presentation'
import { ELECTRON_EXPORTS } from './electron-stand-in'

/** A window that isn't shown yet, whose page and pictures come when the test says so. */
class StandIn extends EventEmitter {
  webContents = new EventEmitter()
  visible = false
  destroyed = false
  isVisible = () => {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    return this.visible
  }
  isDestroyed = () => this.destroyed
}

function open(platform: NodeJS.Platform) {
  const win = new StandIn()
  let shows = 0
  const show = () => {
    shows++
    win.visible = true
  }
  whenPictured(win as unknown as BrowserWindow, show, platform)
  return {
    win,
    shows: () => shows,
    loaded: () => win.webContents.emit('did-stop-loading'),
    pictured: () => win.emit('ready-to-show'),
  }
}

describe('a new window shows', () => {
  beforeEach(() => void jest.useFakeTimers())
  afterEach(() => void jest.useRealTimers())

  test('on Linux though it never says it has a picture, once its page has loaded', () => {
    const { shows, loaded } = open('linux')
    jest.advanceTimersByTime(60_000)
    expect(shows()).toBe(0)
    loaded()
    jest.advanceTimersByTime(PICTURE_MS - 1)
    expect(shows()).toBe(0)
    jest.advanceTimersByTime(1)
    expect(shows()).toBe(1)
  })

  test('at its first picture, without waiting longer', () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const { shows, loaded, pictured } = open(platform)
      pictured()
      expect(shows()).toBe(1)
      loaded()
      jest.advanceTimersByTime(60_000)
      expect(shows()).toBe(1)
    }
  })

  test('once, though pictures come later or its page loads again', () => {
    const { win, shows, loaded, pictured } = open('linux')
    loaded()
    jest.advanceTimersByTime(PICTURE_MS)
    // The user has minimized it since.
    win.visible = false
    pictured()
    loaded()
    jest.advanceTimersByTime(60_000)
    pictured()
    expect(shows()).toBe(1)
  })

  test('not again when something else has shown it meanwhile', () => {
    for (const first of ['loaded', 'pictured'] as const) {
      const window = open('linux')
      window.win.visible = true
      window[first]()
      jest.advanceTimersByTime(60_000)
      // Hidden since, and its page loads again.
      window.win.visible = false
      window.loaded()
      window.pictured()
      jest.advanceTimersByTime(60_000)
      expect(window.shows()).toBe(0)
    }
  })

  test('not when it closed before that', () => {
    const { win, shows, loaded, pictured } = open('linux')
    loaded()
    win.destroyed = true
    jest.advanceTimersByTime(60_000)
    pictured()
    expect(shows()).toBe(0)
  })

  test('only at its first picture on a Mac and on Windows', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const { win, shows, loaded, pictured } = open(platform)
      loaded()
      jest.advanceTimersByTime(60_000)
      expect(shows()).toBe(0)
      win.visible = true
      pictured()
      expect(shows()).toBe(1)
    }
  })
})

test('no window waits for its first picture on its own', () => {
  const waiting = readdirSync('src/main', { recursive: true, encoding: 'utf8' }).filter(
    (file) =>
      file.endsWith('.ts') && readFileSync(`src/main/${file}`, 'utf8').includes("'ready-to-show'"),
  )
  expect(waiting).toEqual(['window-presentation.ts'])
})

// Windows opens a window as large as its smallest though the screen is smaller: on a small laptop
// the message box and Send were under the taskbar.
test('a window is never kept larger than the screen, without its taskbar', () => {
  const screens = (...sizes: [number, number][]) =>
    sizes.map(([width, height]) => ({ workArea: { x: 0, y: 0, width, height } }))
  const usual = { minWidth: 960, minHeight: 640 }
  // 1366 × 768 as it is, and 1920 × 1080 at 150%, have room.
  expect(smallestWindow(screens([1366, 720]))).toEqual(usual)
  expect(smallestWindow(screens([1280, 672]))).toEqual(usual)
  // 1366 × 768 at 125% and at 150%.
  expect(smallestWindow(screens([1093, 566]))).toEqual({ minWidth: 960, minHeight: 566 })
  expect(smallestWindow(screens([911, 464]))).toEqual({ minWidth: 911, minHeight: 464 })
  // Opened on a large screen, the window can be moved to the laptop's.
  expect(smallestWindow(screens([2560, 1392], [1093, 566]))).toEqual({
    minWidth: 960,
    minHeight: 566,
  })
  expect(smallestWindow([])).toEqual(usual)
})

describe('Minimize', () => {
  afterAll(() => void mock.module('electron', () => ELECTRON_EXPORTS))

  /** Whether a window that opens on this desktop is still minimized when asked to. */
  const minimizes = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = 'linux') => {
    const app = new EventEmitter()
    mock.module('electron', () => ({ ...ELECTRON_EXPORTS, app }))
    let asked = 0
    const win = { minimize: () => asked++ }
    keepOnScreen(platform, env)
    app.emit('browser-window-created', {}, win)
    win.minimize()
    return asked === 1
  }
  const SOCKETS = { WAYLAND_DISPLAY: 'wayland-1', SWAYSOCK: '/run/user/1000/sway-ipc.1000.1.sock' }

  test.each([
    { XDG_CURRENT_DESKTOP: 'sway' },
    { XDG_CURRENT_DESKTOP: 'sway:wlroots' },
    { XDG_CURRENT_DESKTOP: 'Hyprland' },
    { XDG_CURRENT_DESKTOP: 'niri' },
    // Started from a console, sway doesn't say its name.
    SOCKETS,
    { ...SOCKETS, XDG_CURRENT_DESKTOP: '' },
  ])('leaves the window alone where there’s no such thing: %j', (env) => {
    expect(minimizes(env)).toBe(false)
  })

  test.each([
    {},
    { XDG_CURRENT_DESKTOP: 'GNOME' },
    { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' },
    { XDG_CURRENT_DESKTOP: 'KDE' },
    { XDG_CURRENT_DESKTOP: 'i3' },
    { XDG_CURRENT_DESKTOP: 'weston' },
    { WAYLAND_DISPLAY: 'wayland-0' },
    // Left over from a sway session before this one
    { ...SOCKETS, XDG_CURRENT_DESKTOP: 'GNOME' },
    { ...SOCKETS, XDG_CURRENT_DESKTOP: 'KDE' },
    { SWAYSOCK: SOCKETS.SWAYSOCK },
  ])('works everywhere else: %j', (env) => {
    expect(minimizes(env)).toBe(true)
  })

  test('is left as it is on a Mac and on Windows', () => {
    expect(minimizes({ XDG_CURRENT_DESKTOP: 'sway' }, 'darwin')).toBe(true)
    expect(minimizes({ XDG_CURRENT_DESKTOP: 'sway' }, 'win32')).toBe(true)
  })
})
