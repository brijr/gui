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

type Who = 'chat' | 'chrome' | 'page' | 'website' | 'overlay' | 'nobody'

/** A tab with its app's page on screen, and a keyboard that one of its views has, or nobody. */
function opening(keyboard: Who) {
  const at = { keyboard, inFront: true, visible: true, phone: false, active: true }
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
      isActive: () => at.active,
      canvas: { x: 0, y: 40, width: 1200, height: 800 },
      sheetShown: false,
      sheetHasKeyboard: false,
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
    chatView: { webContents: contents('chat'), getVisible: () => true },
    // It stays visible itself: only the clip around it hides.
    preview: {
      webContents: contents('page'),
      setBounds: nothing,
      setVisible: nothing,
      getVisible: () => true,
    },
    previewShown: true,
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
    panel: {
      layoutChat: nothing,
      popoutWindow: null,
      focusChat: () => {
        at.keyboard = 'chat'
      },
    },
    ...Object.fromEntries(
      ['syncDrawerOutput', 'placePreviewView', 'showFrame', 'showZoom', 'clearFramePatch'].map(
        (name) => [name, nothing],
      ),
    ),
  })
  Object.defineProperty(tab, 'showsPhone', { get: () => at.phone })
  /** Its server stopped, or nothing answers there. */
  const goes = () => {
    tab.getState().preview.visible = false
    tab.layout()
  }
  /** A website the agent opened over the app, not drawn yet, or held by its turn. */
  const website = (shown: boolean, held = false) => {
    Reflect.set(tab, 'website', {
      view: { webContents: contents('website'), getVisible: () => shown },
      picker: { contents: contents('overlay'), holding: held, view: { getVisible: () => held } },
    })
  }
  return { at, tab, goes, website }
}

/** Every way the keyboard is sent to the page: focus mode or the drawer hidden, a bubble let go. */
const SENT = ['focusPreview', 'focusPage'] as const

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
for (const send of SENT) {
  const { at, tab, goes } = opening('chat')
  tab[send]()
  assert.equal(at.keyboard, 'page')
  // Stopped, crashed or unreachable: nobody sees it, and no key would do anything there.
  goes()
  at.keyboard = 'chat'
  tab[send]()
  assert.equal(at.keyboard, 'chrome')
}
for (const send of SENT) {
  const phone = opening('chat')
  phone.at.phone = true
  phone.tab.layout()
  phone.tab[send]()
  assert.equal(phone.at.keyboard, 'chrome')

  for (const [shown, held, who] of [
    [true, false, 'website'],
    [true, true, 'overlay'],
    [false, false, 'chrome'],
  ] as const) {
    // Whether or not the app under it has a page.
    for (const app of ['runs', 'stopped']) {
      const { at, tab, goes, website } = opening('chat')
      if (app === 'stopped') goes()
      website(shown, held)
      tab[send]()
      assert.equal(at.keyboard, who)
    }
  }

  // Under a sheet the page is out of sight, and its app's stop changes nothing.
  const sheet = opening('chrome')
  Object.assign(Reflect.get(sheet.tab, 'host'), { sheetShown: true, sheetHasKeyboard: true })
  sheet.tab.layout()
  sheet.tab[send]()
  assert.equal(sheet.at.keyboard, 'chrome')
}
{
  // F6 goes round what's on screen: a page that isn't there is no stop on the way.
  const round = (tab: Tab, at: { keyboard: Who }, step: 1 | -1 = 1) =>
    Array.from({ length: 4 }, () => {
      tab.focusPane(step)
      return at.keyboard
    })
  const up = opening('chrome')
  assert.deepEqual(round(up.tab, up.at), ['page', 'chat', 'chrome', 'page'])
  up.goes()
  up.at.keyboard = 'chrome'
  assert.deepEqual(round(up.tab, up.at), ['chat', 'chrome', 'chat', 'chrome'])
  assert.deepEqual(round(up.tab, up.at, -1), ['chat', 'chrome', 'chat', 'chrome'])
  // The page there again, before it's drawn.
  up.tab.getState().preview.visible = true
  up.tab.layout()
  assert.equal(up.at.visible, false)
  assert.deepEqual(round(up.tab, up.at), ['page', 'chat', 'chrome', 'page'])
  // And gone again without having been drawn: the keyboard doesn't stay there.
  up.goes()
  assert.equal(up.at.keyboard, mac ? 'page' : 'chrome')

  const phone = opening('chrome')
  phone.at.phone = true
  phone.tab.layout()
  assert.deepEqual(round(phone.tab, phone.at), ['chat', 'chrome', 'chat', 'chrome'])

  // Another tab, or another window: nobody's keyboard moves.
  for (const field of ['active', 'inFront'] as const) {
    const { at, tab } = opening('chat')
    at[field] = false
    tab.focusPane(1)
    tab.focusPage()
    assert.equal(at.keyboard, 'chat')
  }
}
console.log(`Keyboard on ${system} passed.`)
process.exit(0)
