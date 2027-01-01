import { expect, test } from 'bun:test'
import { typedCharacter } from '../src/renderer/src/chat/typed-key'
import { IS_MAC } from '../src/shared/platform'

const press = (key: string, held: string[] = [], isComposing = false) =>
  typedCharacter({
    key,
    isComposing,
    ctrlKey: held.includes('Control'),
    metaKey: held.includes('Meta'),
    altKey: held.includes('Alt'),
    getModifierState: (name: string) => held.includes(name),
  } as unknown as KeyboardEvent)

// The chat's button takes them for the next message (chat-panel.tsx): a shortcut there would land in it.
test('a key writes its character, and a shortcut, a dead key or an input method none', () => {
  for (const key of ['a', 'Q', 'é', '/', '?', ' ', '7', 'か', '👍']) expect(press(key)).toBe(key)
  const none = [
    'Enter',
    'Escape',
    'Tab',
    'Backspace',
    'ArrowLeft',
    'F6',
    'Shift',
    'Dead',
    'Process',
  ]
  for (const key of [...none, 'Unidentified']) expect(press(key)).toBeNull()
  expect(press('A', ['Shift'])).toBe('A')
  for (const held of ['Control', 'Meta']) expect(press('b', [held])).toBeNull()
  expect(press('b', ['Control', 'Alt'])).toBeNull()
  expect(press('b', ['Meta', 'Alt'])).toBeNull()
  expect(press('k', [], true)).toBeNull()
  // Option writes characters on a Mac; Alt opens menus elsewhere. AltGr is Ctrl and Alt on Windows.
  expect(press('å', ['Alt'])).toBe(IS_MAC ? 'å' : null)
  expect(press('€', ['Control', 'Alt', 'AltGraph'])).toBe('€')
})
