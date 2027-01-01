// Isolated process, run by tests/new-tab-keyboard.test.ts for a Mac and for Windows (Linux is the same).
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import type { WebContentsViewConstructorOptions } from 'electron'
import type { ProjectTab as Tab } from '../../src/main/tab'
import { Events } from '../../src/shared/ipc'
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
const made: WebContentsViewConstructorOptions[] = []
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  WebContentsView: class {
    constructor(options: WebContentsViewConstructorOptions) {
      made.push(options)
    }
    setBackgroundColor() {}
    setVisible() {}
  },
}))
const { ProjectTab } = await import('../../src/main/tab')

Reflect.apply(Reflect.get(ProjectTab.prototype, 'createChatView'), {}, [])
assert.equal(made.length, 1)
assert.equal(made[0]?.webPreferences?.focusOnNavigation, mac)

/** A tab whose chat just got the keyboard, as Electron gives it while its page loads on a Mac. */
function loaded({ project = false, sheet = false, popout = false, inFront = true, active = true }) {
  const at = { keyboard: 'chat', inFront, sheet, active, chatShown: true, box: false }
  const contents = (who: string) => ({
    isDestroyed: () => false,
    isFocused: () => at.keyboard === who,
    // As in Electron, it brings its window to the front too.
    focus: () => {
      at.keyboard = who
      at.inFront = true
    },
  })
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    disposed: false,
    chatLent: false,
    keyboardBeforeLoad: null,
    picker: { contents: null },
    opening: null,
    openingRemote: null,
    state: { project: project ? {} : null },
    chatView: { webContents: contents('chat') },
    sendChat: (channel: string) => {
      if (channel === Events.chatFocus) at.box = true
    },
    panel: {
      popoutWindow: popout ? {} : null,
      get chatInView() {
        return at.chatShown
      },
    },
    host: {
      win: { isFocused: () => at.inFront, webContents: contents('window') },
      isActive: () => at.active,
      get sheetHasKeyboard() {
        return at.sheet
      },
    },
  })
  const before = (who: unknown) => Reflect.set(tab, 'keyboardBeforeLoad', who)
  const call = (name: string) => Reflect.apply(Reflect.get(tab, name), tab, [])
  return {
    at,
    tab,
    focused: () => call('lendKeyboard'),
    /** The preview's page starts loading, and takes the keyboard; what it does as it has loaded */
    loading: () => {
      before(call('keyboardOwner'))
      at.keyboard = 'page'
    },
    loads: () => {
      at.keyboard = 'page'
      call('keepKeyboard')
      before(null)
    },
    opened: () => {
      tab.getState().project = {} as never
      call('returnLent')
    },
  }
}

// Behind a start screen it's the window's, and the chat's again once a project opens.
{
  const { at, tab, focused, opened } = loaded({})
  focused()
  assert.equal(at.keyboard, 'window')
  for (const input of ['mouseMove', 'keyDown', 'mouseWheel']) tab.touched(input)
  opened()
  assert.equal(at.keyboard, 'chat')
  assert.equal(at.box, true)
}
// The preview's page on its way in meanwhile gives it to the chat too.
{
  const { at, focused, opened, loading, loads } = loaded({})
  focused()
  loading()
  opened()
  assert.equal(at.keyboard, 'chat')
  loads()
  assert.equal(at.keyboard, 'chat')
}
// Opened with a click, or from the start screen's form, it stays where that was.
for (const input of ['click', 'form']) {
  const { at, tab, focused, opened } = loaded({})
  focused()
  if (input === 'click') tab.touched('mouseDown')
  else tab.keepLent()
  opened()
  assert.equal(at.keyboard, 'window', input)
}
// A project opened straight away, or its chat loaded again after a crash: the chat's, as it was.
{
  const { at, focused, opened } = loaded({ project: true })
  focused()
  assert.equal(at.keyboard, 'chat')
  at.keyboard = 'page'
  opened()
  assert.equal(at.keyboard, 'page')
}
// Under a sheet it's the sheet's, with a project too, and stays so as one opens.
for (const project of [true, false]) {
  const { at, focused, opened } = loaded({ project, sheet: true })
  focused()
  assert.equal(at.keyboard, 'window')
  // With a project there, it's nothing the next one opened in the tab is owed.
  if (project) at.sheet = false
  opened()
  assert.equal(at.keyboard, 'window')
}
// Popped out, the chat is in a window of its own.
{
  const { at, focused } = loaded({ project: true, sheet: true, popout: true })
  focused()
  assert.equal(at.keyboard, 'chat')
}
// A window behind others, or a tab behind another, isn't brought to the front.
for (const away of [{ inFront: false }, { active: false }]) {
  const { at, focused } = loaded(away)
  focused()
  assert.equal(at.keyboard, 'chat')
  assert.equal(at.inFront, !('inFront' in away))
  Object.assign(at, { inFront: true, active: true })
  focused()
  assert.equal(at.keyboard, 'window')
}
// Gone elsewhere meanwhile, or with the chat hidden, a project that opens doesn't take it.
for (const change of [{ keyboard: 'page' }, { inFront: false }, { chatShown: false }]) {
  const { at, focused, opened } = loaded({})
  focused()
  Object.assign(at, change)
  const before = at.keyboard
  opened()
  assert.equal(at.keyboard, before)
  assert.equal(at.inFront, !('inFront' in change))
}

console.log(`New tab on ${system} passed.`)
process.exit(0)
