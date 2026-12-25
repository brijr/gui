import { describe, expect, test } from 'bun:test'
import { variationLabel } from '../src/main/variations'
import { variationsKey } from '../src/renderer/src/chat/variations-keys'

const press = (key: string, more: Partial<Parameters<typeof variationsKey>[0]> = {}) =>
  variationsKey({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...more,
  })

describe('the versions row in the chat', () => {
  test('names the original, then each version by its place in the set and its name', () => {
    const set = [
      { id: 'original', name: 'Original' },
      { id: 'tight', name: 'Tighter hierarchy' },
      { id: 'big', name: 'Bigger type' },
    ]
    expect(variationLabel(set, 0)).toBe('Original')
    expect(variationLabel(set, 1)).toBe('1 of 2 · Tighter hierarchy')
    expect(variationLabel(set, 2)).toBe('2 of 2 · Bigger type')
  })

  test('with the keyboard, ← and → flip and Esc closes the row', () => {
    expect(press('ArrowLeft')).toBe('previous')
    expect(press('ArrowRight')).toBe('next')
    expect(press('Escape')).toBe('close')
  })

  test('leaves other keys, keys with a modifier, and keys mid-composition to the chat', () => {
    for (const key of ['ArrowUp', 'ArrowDown', 'Enter', ' ', 'Tab', 'a']) {
      expect(press(key)).toBeNull()
    }
    // ⌘← and ⌥← move the caret by line or word, ⇧← selects: none of them are the row's.
    expect(press('ArrowLeft', { metaKey: true })).toBeNull()
    expect(press('ArrowLeft', { altKey: true })).toBeNull()
    expect(press('ArrowRight', { shiftKey: true })).toBeNull()
    expect(press('ArrowRight', { ctrlKey: true })).toBeNull()
    expect(press('Escape', { isComposing: true })).toBeNull()
  })
})
