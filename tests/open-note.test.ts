import { expect, mock, test } from 'bun:test'
import type { ProjectTab as Tab } from '../src/main/tab'
import type { Picked } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')

// A note typed on a pick and not saved with Return: what each way of going on does with it.
// The overlay tells main what's typed as it's typed; e2e/comments.spec.ts does the same with
// the real overlay and page.

/** A tab in Design mode with `ids` picked, whose chat takes what it's sent, or doesn't. */
function picking(ids: string[], { taken = true, remote = false } = {}) {
  const sent: { text: string; notes: (string | undefined)[] }[] = []
  const pick = (id: string) => ({ id, kind: 'element', tag: 'h1' }) as unknown as Picked
  const chat = {
    meta: { agentId: 'claude', commands: [], selection: ids.map(pick) },
    takesImages: (text: string) => text !== '/compact',
    send(text: string) {
      sent.push({ text, notes: chat.meta.selection.map(({ note }) => note) })
      if (taken && chat.takesImages(text)) chat.meta.selection = []
      return taken
    },
    setPickNote(id: string, note: string) {
      chat.meta.selection = chat.meta.selection.map((picked) =>
        picked.id === id ? { ...picked, note: note.trim() || undefined } : picked,
      )
    },
    removeFromSelection(id: string) {
      chat.meta.selection = chat.meta.selection.filter((picked) => picked.id !== id)
    },
    setSelecting: nothing,
    setCanSelect: nothing,
  }
  const picker = {
    picking: true,
    contents: null,
    stop: () => (picker.picking = false),
    setNoteEditing: nothing,
  }
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    unsent: {},
    picker,
    voicePick: null,
    voice: { cancel: nothing },
    remoteSelection: remote ? ids.map(pick) : [],
    state: { remote: remote ? {} : null, preview: { selecting: true, visible: true } },
    resources: {
      chat: remote ? null : chat,
      recordings: { attachments: async () => [], retain: nothing },
      generation: 0,
      stillCurrent: () => true,
    },
    panel: { untuck: () => false, attentionShown: nothing },
    phonePicking: new AbortController(),
    phonePicked: new Map(),
  })
  for (const name of [
    'layout',
    'syncHighlight',
    'syncOutlined',
    'syncPhonePicks',
    'syncRemoteSelection',
    'sendPhoneUrl',
  ])
    Reflect.set(tab, name, nothing)
  Object.assign(tab, {
    patch: (patch: Partial<Tab['state']>) => Object.assign(tab.state, patch),
  })
  Object.defineProperty(tab, 'showsPhone', { value: false })
  const picks = () =>
    remote ? (Reflect.get(tab, 'remoteSelection') as Picked[]) : chat.meta.selection
  return {
    tab,
    chat,
    sent,
    type: (text: string, id = ids[0]) => tab.setPickNoteDraft({ id, text }),
    notes: () => picks().map(({ note }) => note),
  }
}
const nothing = () => undefined

test('a message sent from the box takes the note still open with it, once', async () => {
  const { tab, sent, type, chat } = picking(['a', 'b'])
  type('make it blue', 'b')
  expect(await tab.sendChatMessage('please', [])).toBe(true)
  expect(sent).toEqual([{ text: 'please', notes: [undefined, 'make it blue'] }])
  // The overlay's last keys arrive after the message went, and the pick comes back (⌘Z).
  type('make it blue!', 'b')
  chat.meta.selection = [{ id: 'b' } as Picked]
  await tab.sendChatMessage('and now?', [])
  expect(sent[1]).toEqual({ text: 'and now?', notes: [undefined] })
})

test('what was typed while the message was made ready goes too', async () => {
  const { tab, sent, type } = picking(['a'])
  type('make it')
  const sending = tab.sendChatMessage('please', [])
  type('make it blue')
  await sending
  expect(sent[0].notes).toEqual(['make it blue'])
})

test('a message the chat didn’t take, or that leaves the picks, leaves the note open', async () => {
  const refusing = picking(['a'], { taken: false })
  refusing.tab.setPickNote('a', 'bigger')
  refusing.type('bigger and blue')
  expect(await refusing.tab.sendChatMessage('please', [])).toBe(false)
  expect(refusing.notes()).toEqual(['bigger'])
  // Still open there, it goes at the next try, and Esc could still throw it away.
  await refusing.tab.sendChatMessage('please', [])
  expect(refusing.sent[1].notes).toEqual(['bigger and blue'])

  const compacting = picking(['a'])
  compacting.type('make it blue')
  await compacting.tab.sendChatMessage('/compact', [])
  expect(compacting.notes()).toEqual([undefined])
  await compacting.tab.sendChatMessage('please', [])
  expect(compacting.sent[1].notes).toEqual(['make it blue'])
})

for (const remote of [false, true]) {
  const where = remote ? 'a remote tab' : 'a project'
  test(`Design mode ended any way but Esc keeps the note on its pick (${where})`, async () => {
    const { tab, type, notes } = picking(['a', 'b'], { remote })
    type('make it blue')
    await tab.setSelecting(false)
    expect(notes()).toEqual(['make it blue', undefined])
    // The overlay hears it's over, and says its field closed.
    tab.setPickNoteEditing(false)
    tab.setPickNoteDraft(null)
    expect(notes()).toEqual(['make it blue', undefined])
  })
}

test('Esc throws it away, in the field or from elsewhere, and leaves a saved note as it was', async () => {
  const inField = picking(['a'])
  inField.type('make it blue')
  // What the overlay says at Esc in its field.
  inField.tab.setPickNoteDraft(null)
  inField.tab.setPickNoteEditing(false)
  await inField.tab.setSelecting(false)
  expect(inField.notes()).toEqual([undefined])

  const elsewhere = picking(['a'])
  elsewhere.tab.setPickNote('a', 'bigger')
  elsewhere.type('bigger and blue')
  await elsewhere.tab.setSelecting(false, true)
  elsewhere.tab.setPickNoteEditing(false)
  expect(elsewhere.notes()).toEqual(['bigger'])
})

test('the page loads again under it: the field goes, the words stay on the pick', () => {
  const { tab, type, notes } = picking(['a', 'b'])
  type('make it blue', 'b')
  tab.setPickNoteEditing(false)
  tab.setPickNoteDraft(null)
  expect(notes()).toEqual([undefined, 'make it blue'])
})

test('nothing typed is nothing, and a removed pick stays gone', async () => {
  const empty = picking(['a'])
  empty.type('  ')
  await empty.tab.sendChatMessage('please', [])
  expect(empty.sent[0].notes).toEqual([undefined])

  const removed = picking(['a', 'b'])
  removed.type('make it blue')
  removed.tab.removePick('a')
  removed.type('make it blue!')
  removed.tab.setPickNoteEditing(false)
  await removed.tab.sendChatMessage('please', [])
  expect(removed.sent[0].notes).toEqual([undefined])
})
