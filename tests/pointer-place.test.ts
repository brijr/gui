import { afterEach, describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { BrowserWindow, WebContents } from 'electron'
import { ELECTRON_EXPORTS } from './electron-stand-in'

const app = new EventEmitter()
let asked = { x: 0, y: 0 }
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, on: app.on.bind(app) },
  BrowserWindow: { fromWebContents: (page: Page) => page.window },
  screen: { getCursorScreenPoint: () => asked },
}))
const { followPointer, pointerOnScreen } = await import('../src/main/pointer-place')

class Page extends EventEmitter {
  destroyed = false
  isDestroyed = () => this.destroyed
  constructor(public window: BrowserWindow) {
    super()
    app.emit('web-contents-created', {}, this)
  }
  mouse(type: string, globalX?: number, globalY?: number) {
    this.emit('before-mouse-event', {}, { type, globalX, globalY })
  }
}

const win = {} as BrowserWindow
const other = {} as BrowserWindow
let agent: WebContents | null = null
followPointer((page) => page === agent, true)

afterEach(() => {
  asked = { x: 0, y: 0 }
  agent = null
})

describe('where the pointer is', () => {
  test('on Wayland it’s where the last mouse event had it, until it leaves', () => {
    const page = new Page(win)
    expect(pointerOnScreen(win, true)).toBeNull()
    page.mouse('mouseMove', 300, 200)
    page.mouse('mouseDown', 310, 205)
    expect(pointerOnScreen(win, true)).toEqual({ x: 310, y: 205 })
    page.mouse('mouseLeave', 310, 0)
    expect(pointerOnScreen(win, true)).toBeNull()
  })

  test('a page it left doesn’t take it from the page it went to', () => {
    const page = new Page(win)
    const chat = new Page(win)
    page.mouse('mouseMove', 300, 200)
    chat.mouse('mouseEnter', 900, 200)
    page.mouse('mouseLeave', 900, 200)
    expect(pointerOnScreen(win, true)).toEqual({ x: 900, y: 200 })
  })

  test('over another window, or in a page that closed, nobody can say', () => {
    const page = new Page(other)
    page.mouse('mouseMove', 300, 200)
    expect(pointerOnScreen(win, true)).toBeNull()
    expect(pointerOnScreen(other, true)).toEqual({ x: 300, y: 200 })
    page.destroyed = true
    expect(pointerOnScreen(other, true)).toBeNull()
  })

  test('the agent’s mouse isn’t the pointer', () => {
    const page = new Page(win)
    page.mouse('mouseMove', 300, 200)
    agent = page as unknown as WebContents
    page.mouse('mouseMove', 20, 20)
    page.mouse('mouseLeave', 20, 20)
    expect(pointerOnScreen(win, true)).toEqual({ x: 300, y: 200 })
  })

  test('where the system says, its answer counts', () => {
    const page = new Page(win)
    page.mouse('mouseMove', 300, 200)
    asked = { x: 640, y: 0 }
    expect(pointerOnScreen(win, true)).toEqual({ x: 640, y: 0 })
    asked = { x: 0, y: 0 }
    expect(pointerOnScreen(win, false)).toEqual({ x: 0, y: 0 })
  })

  test('off Linux nothing is followed', () => {
    const before = app.listenerCount('web-contents-created')
    followPointer(() => false, false)
    expect(app.listenerCount('web-contents-created')).toBe(before)
  })
})
