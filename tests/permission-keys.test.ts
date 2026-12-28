import { afterEach, beforeEach, expect, test } from 'bun:test'
import { listenForAnswers } from '../src/renderer/src/chat/permission-keys'
import { IS_MAC } from '../src/shared/platform'

// Which presses of ⌘↩ and ⌘⌫ (Ctrl on Windows and Linux) answer a waiting permission card.

class FakeElement {
  isContentEditable = false
  textContent = ''
}
class FakeInput extends FakeElement {
  type = 'text'
  value = ''
}
class FakeTextArea extends FakeElement {
  value = ''
}
const stubs = {
  HTMLElement: FakeElement,
  HTMLInputElement: FakeInput,
  HTMLTextAreaElement: FakeTextArea,
}
const real = Object.fromEntries(
  ['window', ...Object.keys(stubs)].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ]),
)

let page: EventTarget
let box: FakeElement
let waiting: string[]
let answers: string[]
let off: () => void
beforeEach(() => {
  page = new EventTarget()
  Object.assign(globalThis, stubs, { window: page })
  box = Object.assign(new FakeElement(), { isContentEditable: true })
  waiting = ['one', 'two', 'three']
  answers = []
  off = listenForAnswers((allow) => {
    const card = waiting.shift()
    if (card) answers.push(`${allow ? 'allow' : 'deny'} ${card}`)
    return card !== undefined
  })
})
afterEach(() => {
  off()
  for (const [name, own] of Object.entries(real)) {
    if (own) Object.defineProperty(globalThis, name, own)
    else delete (globalThis as Record<string, unknown>)[name]
  }
})

let command = false
function key(type: 'keydown' | 'keyup', name: string, more: object = {}, target: unknown = box) {
  const event = new Event(type, { cancelable: true })
  const modifiers = { metaKey: command && IS_MAC, ctrlKey: command && !IS_MAC }
  Object.assign(event, { key: name, altKey: false, shiftKey: false, repeat: false }, modifiers)
  Object.defineProperty(event, 'target', { value: target })
  page.dispatchEvent(Object.assign(event, more))
  return event.defaultPrevented
}
const down = () => {
  command = true
  key('keydown', IS_MAC ? 'Meta' : 'Control')
}
const up = () => {
  command = false
  key('keyup', IS_MAC ? 'Meta' : 'Control')
}
const press = (name: string, more?: object, target?: unknown) => key('keydown', name, more, target)
const REPEAT = { repeat: true }

test('a press answers one card; held on, it answers no other and goes nowhere', () => {
  down()
  expect(press('Backspace')).toBe(true)
  for (let i = 0; i < 5; i++) expect(press('Backspace', REPEAT)).toBe(true)
  expect(press('Enter')).toBe(true)
  for (let i = 0; i < 5; i++) expect(press('Enter', REPEAT)).toBe(true)
  up()
  expect(answers).toEqual(['deny one', 'allow two'])
  // With no card, a press is the page's; what's still held is nobody's.
  waiting = []
  down()
  expect(press('Enter')).toBe(false)
  expect(press('Enter', REPEAT)).toBe(true)
  up()
})

test('emptying the box refuses nothing until ⌘ is let go of', () => {
  box.textContent = 'fix the header'
  down()
  expect(press('Backspace')).toBe(false)
  box.textContent = 'fix'
  expect(press('Backspace', REPEAT)).toBe(false)
  box.textContent = ''
  expect(press('Backspace', REPEAT)).toBe(true)
  // Let go of and pressed again, ⌘ still down.
  key('keyup', 'Backspace')
  expect(press('Backspace')).toBe(true)
  expect(answers).toEqual([])
  // It says nothing about Allow.
  press('Enter')
  expect(answers).toEqual(['allow one'])
  up()
  down()
  press('Backspace')
  expect(answers).toEqual(['allow one', 'deny two'])
  up()
})

test('a key let go of in another window isn’t waited for', () => {
  box.textContent = 'fix'
  down()
  press('Backspace')
  page.dispatchEvent(new Event('blur'))
  box.textContent = ''
  press('Backspace')
  expect(answers).toEqual(['deny one'])
  up()
})

test('in any field, text goes first, and keys with other modifiers answer nothing', () => {
  down()
  for (const Field of [FakeInput, FakeTextArea]) {
    const field = Object.assign(new Field(), { value: 'x' })
    expect(press('Backspace', {}, field)).toBe(false)
  }
  up()
  down()
  for (const more of [{ shiftKey: true }, { altKey: true }, { isComposing: true }]) {
    expect(press('Enter', more)).toBe(false)
    expect(press('Backspace', more)).toBe(false)
  }
  up()
  expect(press('Backspace')).toBe(false)
  expect(answers).toEqual([])
  off()
  down()
  expect(press('Backspace')).toBe(false)
  up()
})
