import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import type { BrowserWindow } from 'electron'
import { PICTURE_MS, whenPictured } from '../src/main/window-presentation'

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
