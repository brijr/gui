// Isolated process, run by tests/page-keyboard.test.ts for a Mac and for Windows (Linux is the same).
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import type { ProjectTab as Tab } from '../../src/main/tab'
import * as platform from '../../src/shared/platform'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const system = process.argv[2]
const mac = system === 'mac'
mock.module('../../src/shared/platform', () => ({
  ...platform,
  IS_MAC: mac,
  IS_WINDOWS: !mac,
  IS_LINUX: false,
}))
mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../../src/main/tab')

type Who = 'chat' | 'chrome' | 'page' | 'nobody'

/** A tab with its app's page on screen, and a keyboard that one of its views has, or nobody. */
function opening(keyboard: Who) {
  const at = { keyboard, inFront: true, visible: true }
  const contents = (who: Who) => ({
    isDestroyed: () => false,
    isFocused: () => at.keyboard === who,
    // As in Electron, it brings its window to the front too.
    focus: () => {
      at.keyboard = who
      at.inFront = true
    },
  })
  const nothing = () => undefined
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    disposed: false,
    host: {
      win: { isFocused: () => at.inFront, webContents: contents('chrome'), contentView: {} },
      isActive: () => true,
      canvas: { x: 0, y: 40, width: 1200, height: 800 },
      sheetShown: false,
      setPageOverChrome: nothing,
    },
    state: {
      project: {},
      nameQuestion: null,
      preview: { visible: true, viewport: 'desktop', frame: null, zoom: 1, selecting: false },
    },
    cameras: {},
    resources: {},
    website: null,
    chatView: { webContents: contents('chat') },
    preview: { webContents: contents('page'), setBounds: nothing, setVisible: nothing },
    previewClip: {
      setBounds: nothing,
      // On Windows and Linux a view hidden with the keyboard in it leaves it with nobody.
      setVisible: (visible: boolean) => {
        at.visible = visible
        if (!visible && at.keyboard === 'page') at.keyboard = 'nobody'
      },
    },
    morph: { finish: nothing, place: () => null },
    picker: { picking: false, guiding: false },
    guides: { on: false, place: nothing },
    emulation: { set: async () => undefined, scale: 1 },
    panel: { layoutChat: nothing },
    ...Object.fromEntries(
      ['syncDrawerOutput', 'placePreviewView', 'showFrame', 'showZoom', 'clearFramePatch'].map(
        (name) => [name, nothing],
      ),
    ),
  })
  Object.defineProperty(tab, 'showsPhone', { value: false })
  /** Its server stopped, or nothing answers there. */
  const goes = () => {
    tab.getState().preview.visible = false
    tab.layout()
  }
  return { at, tab, goes }
}

{
  const { at, goes } = opening('page')
  goes()
  assert.equal(at.visible, false)
  // A Mac finds the next one itself, and its shortcuts are the menu bar's.
  assert.equal(at.keyboard, mac ? 'nobody' : 'chrome')
}
for (const who of ['chat', 'chrome', 'nobody'] as const) {
  // Typed in just then, it keeps every key.
  const { at, goes } = opening(who)
  goes()
  assert.equal(at.keyboard, who)
}
{
  // Another program, or the chat in its own window, is in front: Gui's window stays behind it.
  const { at, goes } = opening('page')
  at.inFront = false
  goes()
  assert.equal(at.inFront, false)
  assert.equal(at.visible, false)
}
{
  // Gone already, it's not asked again: whoever has the keyboard by then keeps it.
  const { at, tab, goes } = opening('page')
  goes()
  at.keyboard = 'page'
  tab.layout()
  assert.equal(at.keyboard, 'page')
}
console.log(`Keyboard on ${system} passed.`)
process.exit(0)
