import { describe, expect, test } from 'bun:test'
import { Presses } from '../src/renderer/src/chat/second-press'

// Which clicks belong to a double-click on another button (src/renderer/src/chat/second-press.ts).

/** Presses on each in turn, as one goes on clicking in one place, and whether the last counts. */
function counts(controls: (string | null)[], count = controls.length) {
  const presses = new Presses<string>()
  for (const control of controls) presses.press(control)
  return !presses.isSecondOfAnother(controls.at(-1) ?? '', count)
}

describe('a click on Stop', () => {
  test('does nothing as the second of a double-click on Send', () => {
    expect(counts(['Send', 'Stop'])).toBe(false)
  })

  test('counts by itself, a moment after Send too', () => {
    expect(counts(['Send', 'Stop'], 1)).toBe(true)
  })

  test('counts from the keyboard', () => {
    expect(counts(['Send', 'Stop'], 0)).toBe(true)
  })

  test('counts when they go on clicking', () => {
    expect(counts(['Send', 'Stop', 'Stop'])).toBe(true)
  })

  test('counts twice in a double-click on Stop itself', () => {
    expect(counts(['Send', 'Stop', 'Stop'], 2)).toBe(true)
  })

  test('counts when the press before was on no button', () => {
    expect(counts(['Send', null, 'Stop'], 2)).toBe(true)
  })
})

test('a double-click on Remove takes one waiting message', () => {
  expect(counts(['Remove a', 'Remove b'])).toBe(false)
  expect(counts(['Remove a', 'Remove b', 'Remove b'])).toBe(true)
})
