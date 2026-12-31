import { expect, test } from 'bun:test'
import { asideOfChat } from '../src/renderer/src/app/aside-of-chat'
import type { ChatCover } from '../src/shared/types'

// In the smallest window the floating chat covered the buttons of the canvas's own cards: "Fix
// with Claude Code" and "Save and start", the way out for an app that doesn't start.

const panel: ChatCover = { x: 'left', y: 'bottom', width: 372, height: 372 }
const box: ChatCover = { ...panel, height: 191 }
/** The canvas of a window this large, and the column a card has in it. */
const at = (width: number, height: number) => [{ width, height: height - 44 }, width - 84] as const
const stopped = { width: 384, height: 200 }
const form = { width: 384, height: 416 }

test('a card the chat would cover stands beside it', () => {
  for (const chat of [panel, { ...panel, x: 'right' }, { ...panel, y: 'top' }] as const) {
    expect(asideOfChat(...at(960, 640), stopped, chat)).toBe(372)
    expect(asideOfChat(...at(1100, 700), stopped, chat)).toBe(372)
  }
  // The message box alone reaches the end of a tall one, and one that scrolls is under any chat.
  expect(asideOfChat(...at(960, 640), form, box)).toBe(372)
  expect(asideOfChat(...at(960, 640), { width: 384, height: 900 }, box)).toBe(372)
})

test('a card the chat doesn’t reach stays in the middle', () => {
  expect(asideOfChat(...at(960, 640), stopped, null)).toBe(0)
  // Over the message box, narrower than what the panel leaves, and in a window with room for both.
  expect(asideOfChat(...at(960, 640), stopped, box)).toBe(0)
  expect(asideOfChat(...at(960, 640), { width: 192, height: 60 }, panel)).toBe(0)
  expect(asideOfChat(...at(1440, 920), form, { ...panel, height: 532 })).toBe(0)
})

test('with no room for it beside a wide chat, a card stays where it is', () => {
  expect(asideOfChat(...at(960, 640), stopped, { ...panel, width: 492 })).toBe(492)
  expect(asideOfChat(...at(960, 640), stopped, { ...panel, width: 493 })).toBe(0)
})
