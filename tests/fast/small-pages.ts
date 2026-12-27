// Isolated process: the Electron stub, and Linux, must not reach other tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

/** As Electron's: what it's asked once its process has ended never answers. */
class Contents extends EventEmitter {
  loads = 0
  private alive = false
  setWindowOpenHandler() {}
  isDestroyed = () => false
  focus() {}
  close() {}
  async loadURL() {
    this.loads++
    await sleep(1)
    this.alive = true
    this.emit('did-finish-load')
  }
  executeJavaScript(code: string) {
    if (!this.alive) return new Promise(() => {})
    if (!code.includes('__openMenu')) return Promise.resolve()
    opened++
    // A menu answers once it's chosen from.
    return new Promise(() => {})
  }
  crash() {
    this.alive = false
    this.emit('render-process-gone', {}, { reason: 'oom', exitCode: 9 })
  }
}
/** Menus that opened on a page that was there. */
let opened = 0
const views: View[] = []
class View {
  webContents = new Contents()
  private visible = true
  constructor() {
    views.push(this)
  }
  setBackgroundColor() {}
  setBounds() {}
  setVisible(visible: boolean) {
    this.visible = visible
  }
  getVisible = () => this.visible
}
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  WebContentsView: View,
  webContents: { getFocusedWebContents: () => null },
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
}))
Object.defineProperty(process, 'platform', { value: 'linux' })
const { windowTooltip } = await import('../../src/main/tooltip')
const { popupMenu } = await import('../../src/main/popup-menu')
const { dockTarget } = await import('../../src/main/dock-target')

/** The window's views: the chat is always there. */
const children: unknown[] = [{}]
const win = Object.assign(new EventEmitter(), {
  isDestroyed: () => false,
  getContentSize: () => [1200, 800],
  getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
  getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
  contentView: {
    children,
    addChildView: (view: unknown) => children.push(view),
    removeChildView: (view: unknown) => {
      if (children.includes(view)) children.splice(children.indexOf(view), 1)
    },
  },
}) as never

/** Shows it, ends its process while it shows, then shows it again. */
async function comesBack(what: string, show: () => void, hide: () => void) {
  show()
  const view = views.at(-1)
  assert.ok(view)
  const page = view.webContents
  const shows = () => children.includes(view) && view.getVisible()
  await sleep(10)
  assert.equal(shows(), true, `${what} shows`)
  page.crash()
  assert.equal(shows(), false, `${what} goes with its process`)
  // Nothing is loaded for one that nobody asks for: it might end again and again.
  await sleep(10)
  assert.equal(page.loads, 1, `${what} waits to be asked for`)
  show()
  await sleep(10)
  assert.equal(shows(), true, `${what} is back`)
  hide()
  show()
  await sleep(10)
  assert.equal(shows(), true, `${what} shows once more`)
  assert.equal(page.loads, 2, `${what} was loaded again once`)
  hide()
}

const box = { x: 10, y: 10, width: 30, height: 30 }
const tip = { label: 'Reload', anchor: box, size: { width: 80, height: 26 }, barBottom: 44 }
await comesBack(
  'the tooltip',
  () => windowTooltip(win).show(tip as never),
  () => windowTooltip(win).hide(),
)
let closed = 0
const menu = { window: win, x: 10, y: 10, callback: () => closed++ }
await comesBack(
  'a menu',
  () => popupMenu([{ label: 'Copy', click: () => {} }], menu),
  () => (win as EventEmitter).emit('blur'),
)
// Each of the three was told it's over, the one whose process ended too.
assert.equal(closed, 3)
assert.equal(opened, 3)
await comesBack(
  'the dock outline',
  () => dockTarget(win).show(box, {} as never),
  () => dockTarget(win).hide(true),
)
console.log('Small pages passed.')
process.exit(0)
