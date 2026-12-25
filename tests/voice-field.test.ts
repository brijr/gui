import { afterAll, describe, expect, test } from 'bun:test'

// The renderer's modules reach for `window.gui` as they load; provide a minimal stand-in.
const realWindow = globalThis.window
globalThis.window = {
  gui: { getSymbols: () => Promise.resolve({}) },
} as unknown as Window & typeof globalThis
afterAll(() => {
  globalThis.window = realWindow
})

// Voice mode in a pick's field (pick/note-field.tsx): what it shows while a comment is said
// into it, and which keys let the user take over to type or fix it.
const { voiceFieldView, voiceTypingEdit } = await import('../src/renderer/src/pick/note-field')

test('listening: the words as heard so far, not to be typed over', () => {
  const view = voiceFieldView(
    { state: 'listening', settled: 'Make this', guess: 'bigger', level: 0.4 },
    '',
  )
  expect(view).toEqual({ saying: true, held: false, text: 'Make this bigger' })
})

test('waiting to go: the words that go', () => {
  const view = voiceFieldView({ state: 'sending', text: 'Make this bigger.' }, '')
  expect(view).toEqual({ saying: true, held: false, text: 'Make this bigger.' })
})

test('held: the words are the field’s to fix, as if typed', () => {
  const view = voiceFieldView({ state: 'held', text: 'Make it red' }, 'Make it blue')
  expect(view).toEqual({ saying: false, held: true, text: 'Make it blue' })
})

test('a note about the comment, or none: the field as it is, for typing', () => {
  const note = { state: 'note', message: 'Gui can’t use the microphone.' } as const
  expect(voiceFieldView(note, 'typed')).toEqual({ saying: false, held: false, text: 'typed' })
  expect(voiceFieldView(null, 'typed')).toEqual({ saying: false, held: false, text: 'typed' })
})

describe('typing while Voice mode is listening or sending', () => {
  const key = (
    k: string,
    mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {},
  ) => ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...mods,
  })

  test('Backspace deletes the last character and hands off to typing', () => {
    expect(voiceTypingEdit(key('Backspace'), 'Make it blu')).toBe('Make it bl')
    expect(voiceTypingEdit(key('Backspace'), '')).toBe('')
  })

  test('printable characters append to heard words or start from scratch', () => {
    expect(voiceTypingEdit(key('e'), 'Make it blu')).toBe('Make it blue')
    expect(voiceTypingEdit(key('m'), '')).toBe('m')
  })

  test('navigation keys keep the heard text so the user can move and edit', () => {
    for (const nav of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Delete']) {
      expect(voiceTypingEdit(key(nav), 'Make it blue')).toBe('Make it blue')
    }
  })

  test('Enter, Escape, modifiers, and shortcuts stay Voice mode’s or the app’s', () => {
    expect(voiceTypingEdit(key('Enter'), 'Make it blue')).toBeNull()
    expect(voiceTypingEdit(key('Escape'), 'Make it blue')).toBeNull()
    expect(voiceTypingEdit(key('Shift'), 'Make it blue')).toBeNull()
    expect(voiceTypingEdit(key('Tab'), 'Make it blue')).toBeNull()
    expect(voiceTypingEdit(key('c', { metaKey: true }), 'Make it blue')).toBeNull()
    expect(voiceTypingEdit(key('v', { ctrlKey: true }), 'Make it blue')).toBeNull()
    expect(voiceTypingEdit(key('a', { altKey: true }), 'Make it blue')).toBeNull()
  })
})
