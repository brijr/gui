import { expect, mock, test } from 'bun:test'
import type { ProjectTab as Tab } from '../src/main/tab'
import { ELECTRON_EXPORTS } from './electron-stand-in'

mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')

type Who = 'chat' | 'chrome' | 'page' | 'overlay' | 'nobody'

/** A tab with Design mode's part of it, and a keyboard that one of its views has, or nobody. */
function opening({ docked = false, popped = false } = {}) {
  const at: { keyboard: Who; calls: string[] } = { keyboard: 'chat', calls: [] }
  const contents = (who: Who) => ({
    isDestroyed: () => false,
    isFocused: () => at.keyboard === who,
    focus: () => {
      at.calls.push(who)
      at.keyboard = who
    },
    getURL: () => 'http://localhost:3000/',
  })
  const chat = contents('chat')
  const page = contents('page')
  const overlay = contents('overlay')
  const shown = { overlay: false, chat: true }
  const host = {
    win: { isFocused: () => true, webContents: contents('chrome') },
    sheetShown: false,
    isActive: () => true,
  }
  const popoutWindow = popped
    ? {
        isFocused: () => at.keyboard === 'chat',
        isDestroyed: () => false,
        focus: () => at.calls.push('popout'),
      }
    : null
  const picker = {
    picking: false,
    contents: overlay,
    view: { getVisible: () => shown.overlay },
    start() {
      this.picking = shown.overlay = true
      overlay.focus()
    },
    // Hidden with the keyboard in it, a view leaves it with nobody.
    stop() {
      this.picking = shown.overlay = false
      if (at.keyboard === 'overlay') at.keyboard = 'nobody'
    },
  }
  const nothing = () => undefined
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    host,
    picker,
    state: {
      project: {},
      remote: null,
      nameQuestion: null,
      preview: { selecting: false, visible: true, voice: false, target: 'web', website: null },
    },
    chatView: { webContents: chat },
    preview: { webContents: page, getVisible: () => true },
    previewShown: true,
    website: null,
    keyboardBeforeLoad: null,
    keyboardBeforePicking: null,
    resources: { chat: { setCanSelect: nothing, setSelecting: nothing, meta: { selection: [] } } },
    panel: {
      popoutWindow,
      docked,
      get chatInView() {
        return shown.chat
      },
      untuck: nothing,
      attentionShown: nothing,
      focusChat: () => {
        at.calls.push('message box')
        at.keyboard = 'chat'
      },
    },
    morph: { finish: nothing },
    inspector: { clearHighlight: async () => undefined },
    phonePicking: new AbortController(),
    phonePicked: new Map(),
    ...Object.fromEntries(
      [
        'layout',
        'syncHighlight',
        'syncOutlined',
        'syncPhonePicks',
        'sendPhoneUrl',
        'startHeldChat',
        'cancelRehighlight',
        'cursorOverPreview',
        'previewOffset',
      ].map((name) => [name, nothing]),
    ),
  })
  Object.assign(tab, {
    isAllowedPreviewUrl: () => true,
    patch: (patch: Partial<Tab['state']>) => Object.assign(tab.state, patch),
  })
  for (const [name, value] of Object.entries({ pageShown: true, showsPhone: false }))
    Object.defineProperty(tab, name, { value })
  const field = (name: string, value: unknown) => Reflect.set(tab, name, value)
  return { tab, at, shown, host, page, chat, overlay, field }
}

for (const [who, options, calls] of [
  ['chat', {}, ['message box']],
  ['chat', { docked: true }, ['chat']],
  ['chat', { popped: true }, ['chat']],
  ['page', {}, ['page']],
  ['chrome', {}, ['chrome']],
] as const) {
  test(`Design mode ended without a pick: the keyboard is back in the ${who} (${JSON.stringify(options)})`, async () => {
    const { tab, at } = opening(options)
    at.keyboard = who
    await tab.setSelecting(true)
    expect<Who>(at.keyboard).toBe('overlay')
    at.calls = []
    await tab.setSelecting(false)
    expect(at.keyboard).toBe(who)
    expect(at.calls.filter((call) => call !== 'popout')).toEqual([...calls])
  })
}

test('gone elsewhere meanwhile, the keyboard stays there', async () => {
  const elsewhere = async (go: (opened: ReturnType<typeof opening>) => void) => {
    const opened = opening()
    await opened.tab.setSelecting(true)
    go(opened)
    opened.at.calls = []
    await opened.tab.setSelecting(false)
    return opened.at.calls
  }
  // A click in the page's toolbar, another window or app, another tab, a sheet.
  expect(await elsewhere(({ at }) => (at.keyboard = 'chrome'))).toEqual([])
  expect(await elsewhere(({ host }) => (host.win.isFocused = () => false))).toEqual([])
  expect(await elsewhere(({ host }) => (host.isActive = () => false))).toEqual([])
  expect(await elsewhere(({ host }) => (host.sheetShown = true))).toEqual([])
})

test('what had the keyboard is out of sight: the window has it', async () => {
  const hidden = opening()
  await hidden.tab.setSelecting(true)
  hidden.shown.chat = false
  await hidden.tab.setSelecting(false)
  expect<Who>(hidden.at.keyboard).toBe('chrome')

  const stopped = opening()
  stopped.at.keyboard = 'page'
  await stopped.tab.setSelecting(true)
  stopped.field('previewShown', false)
  await stopped.tab.setSelecting(false)
  expect<Who>(stopped.at.keyboard).toBe('chrome')
})

test('on a Mac the popped-out chat counts as focused behind the window: the page has it back', async () => {
  const { tab, at, chat, page } = opening({ popped: true })
  at.keyboard = 'page'
  chat.isFocused = () => true
  await tab.setSelecting(true)
  await tab.setSelecting(false)
  expect(at.keyboard).toBe('page')
  expect(page.isFocused()).toBe(true)
})

test('a page still loading as Design mode ends leaves the keyboard where it went', async () => {
  const { tab, at, chat, overlay, field } = opening()
  await tab.setSelecting(true)
  // The load, begun while picking, gives the keyboard back to who had it: the overlay.
  field('keyboardBeforeLoad', overlay)
  await tab.setSelecting(false)
  expect(at.keyboard).toBe('chat')
  expect(Reflect.get(tab, 'keyboardBeforeLoad')).toBe(chat as never)
})
