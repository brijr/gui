import { expect, mock, test } from 'bun:test'
import type { ProjectTab as Tab } from '../src/main/tab'
import { ELECTRON_EXPORTS } from './electron-stand-in'

mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')

/** A tab under a sheet, or not; `took` lists what the keys had it do. */
function opening(sheet: 'open' | 'fading' | null) {
  const took: string[] = []
  const contents = (name: string, focused = false) => ({
    isFocused: () => focused,
    isDestroyed: () => false,
    focus: () => took.push(name),
    getURL: () => 'http://localhost:3000/',
  })
  const does = (name: string) => () => void took.push(name)
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    host: {
      win: { isFocused: () => true, webContents: contents('chrome', true) },
      isActive: () => true,
      sheetShown: sheet !== null,
      sheetHasKeyboard: sheet === 'open',
    },
    state: { nameQuestion: null, remote: null, preview: { selecting: false } },
    preview: { webContents: contents('page'), getVisible: () => true },
    // As a sheet fades out, the page isn't back yet.
    previewShown: sheet === null,
    chatView: { webContents: contents('chat'), getVisible: () => true },
    website: null,
    panel: { popoutWindow: null, focusChat: does('chat'), untuck: () => undefined },
    picker: { picking: false, start: does('Design mode') },
    resources: {
      chat: {},
      board: { openId: null, selected: ['frame'], frames: [{ id: 'frame' }] },
    },
    openFrame: async () => does('frame')(),
    sendChat: does('model picker'),
    startHeldChat: () => undefined,
  })
  for (const [name, value] of Object.entries({ showsPhone: false, pageShown: true }))
    Object.defineProperty(tab, name, { value })
  return { tab, took }
}

test('under a sheet, ⌘D, ⌘\\, F6 and ⇧⌘M leave it the keyboard', async () => {
  const { tab, took } = opening('open')
  tab.focusPreview()
  tab.focusPane(1)
  tab.focusPane(-1)
  tab.chooseModel()
  await tab.toggleSelect()
  await tab.setSelecting(true)
  expect(took).toEqual([])
})

test('as a sheet fades out, and with none, they do their work', () => {
  for (const sheet of ['fading', null] as const) {
    const { tab, took } = opening(sheet)
    tab.focusPreview()
    tab.focusPane(1)
    tab.focusPane(-1)
    tab.chooseModel()
    const page = sheet === 'fading' ? ['chrome', 'chat'] : ['page', 'page']
    expect(took).toEqual([...page, 'chat', 'chat', 'model picker'])
  }
})

test('the popped-out chat isn’t under the sheet: ⇧⌘M opens its models', () => {
  const { tab, took } = opening('open')
  Reflect.set(tab, 'panel', { ...Reflect.get(tab, 'panel'), popoutWindow: {} })
  tab.chooseModel()
  expect(took).toEqual(['chat', 'model picker'])
})

test('before and after closed: the keyboard is back in the chat, or the page if that’s hidden', () => {
  for (const chatInView of [true, false]) {
    const { tab, took } = opening(null)
    Reflect.set(tab, 'panel', { popoutWindow: null, chatInView })
    tab.returnToChat()
    expect(took).toEqual([chatInView ? 'chat' : 'page'])
  }
})
