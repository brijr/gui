import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { fromHeldKey, hearKeys } from '../src/main/held-key'

test('a menu item knows a click by its keys held down from a press, or the pointer', () => {
  const [page, chat] = [new EventEmitter(), new EventEmitter()]
  for (const wc of [page, chat]) hearKeys(wc as unknown as WebContents)
  const key = (wc: EventEmitter, type: string, isAutoRepeat: boolean) =>
    wc.emit('before-input-event', {}, { type, isAutoRepeat })
  const byKeys = { triggeredByAccelerator: true }

  expect(fromHeldKey(byKeys)).toBe(false)
  key(page, 'keyDown', false)
  expect(fromHeldKey(byKeys)).toBe(false)
  key(page, 'keyDown', true)
  expect(fromHeldKey(byKeys)).toBe(true)
  // Chosen in the menu meanwhile, or clicked from code.
  expect(fromHeldKey({ triggeredByAccelerator: false })).toBe(false)
  expect(fromHeldKey(undefined)).toBe(false)
  // Let go of, while a slow page still passes its last repeat on to the menu.
  key(page, 'keyUp', false)
  expect(fromHeldKey(byKeys)).toBe(true)
  key(page, 'keyDown', false)
  expect(fromHeldKey(byKeys)).toBe(false)
  key(page, 'keyDown', true)
  key(chat, 'keyDown', false)
  expect(fromHeldKey(byKeys)).toBe(false)
})
