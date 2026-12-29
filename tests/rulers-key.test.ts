import { expect, test } from 'bun:test'
import { isRulersKey } from '../src/shared/preview-guides'

// What the key where R is on a US keyboard types with Shift, and what types an R elsewhere.

test('⇧R is where R is on keyboards without Latin letters', () => {
  for (const key of ['К', 'Ρ', 'ر', 'ק', 'พ']) expect(isRulersKey({ key, code: 'KeyR' })).toBe(true)
})

test('on keyboards with Latin letters it is only their own R', () => {
  expect(isRulersKey({ key: 'R', code: 'KeyR' })).toBe(true)
  expect(isRulersKey({ key: 'R', code: 'KeyO' })).toBe(true)
  // Dvorak, Colemak, Turkish F; Caps Lock; a sign; dead keys and an input method's own.
  for (const key of ['P', 'I', 'r', '®', '‰', 'Dead', 'Process', 'Unidentified'])
    expect(isRulersKey({ key, code: 'KeyR' })).toBe(false)
})

test('no other key of a Russian keyboard', () => {
  expect(isRulersKey({ key: 'К', code: 'KeyT' })).toBe(false)
  expect(isRulersKey({ key: 'Е', code: 'KeyT' })).toBe(false)
})
