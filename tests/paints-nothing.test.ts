import { describe, expect, test } from 'bun:test'
import { paintsNothing, topmostDrawn } from '../src/main/inspector'

const CLEAR = 'rgba(0, 0, 0, 0)'
const SIDES = ['top', 'right', 'bottom', 'left']

/**
 * What PAINT_FACTS reads off a toast library's empty full-viewport container, in Chromium's
 * computed styles: pointer-events: none and nothing drawn. `style` and `facts` change it.
 */
function layer(style: Record<string, string> = {}, facts: Record<string, unknown> = {}) {
  const borders = SIDES.flatMap((side) => [
    [`border-${side}-style`, 'none'],
    [`border-${side}-width`, '0px'],
    [`border-${side}-color`, 'rgb(0, 0, 0)'],
  ])
  return {
    style: {
      'pointer-events': 'none',
      'background-color': CLEAR,
      'background-image': 'none',
      ...Object.fromEntries(borders),
      'outline-style': 'none',
      'outline-width': '0px',
      'outline-color': 'rgb(0, 0, 0)',
      'box-shadow': 'none',
      'backdrop-filter': 'none',
      ...style,
    },
    invisible: false,
    tag: 'div',
    svg: false,
    overText: false,
    ...facts,
  }
}

describe('paintsNothing', () => {
  test('an empty pointer-events: none layer paints nothing, so a pick passes through it', () => {
    expect(paintsNothing(layer())).toBe(true)
  })

  test('without pointer-events: none of its own (only inert) the pick stays on it', () => {
    expect(paintsNothing(layer({ 'pointer-events': 'auto' }))).toBe(false)
  })

  test('a layer nobody can see, at opacity: 0 or inside something that is, paints nothing', () => {
    // A modal's backdrop, faded out but kept in the page.
    const backdrop = layer({ 'background-color': 'rgba(0, 0, 0, 0.5)' }, { invisible: true })
    expect(paintsNothing(backdrop)).toBe(true)
    expect(paintsNothing(layer({}, { invisible: true, overText: true, tag: 'img' }))).toBe(true)
    expect(paintsNothing(layer({ 'pointer-events': 'auto' }, { invisible: true }))).toBe(false)
  })

  test('its own text, an icon, an image or a field under the pointer keeps the pick on it', () => {
    expect(paintsNothing(layer({}, { overText: true }))).toBe(false)
    expect(paintsNothing(layer({}, { tag: 'svg', svg: true }))).toBe(false)
    expect(paintsNothing(layer({}, { tag: 'path', svg: true }))).toBe(false)
    for (const tag of ['img', 'video', 'canvas', 'iframe', 'input', 'textarea', 'select']) {
      expect(paintsNothing(layer({}, { tag }))).toBe(false)
    }
  })

  test('a background keeps the pick: a color in any color space, or an image', () => {
    for (const color of [
      'rgb(24, 24, 27)',
      'rgba(0, 0, 0, 0.5)',
      'oklch(0.21 0.006 285.885)',
      'color(display-p3 1 0 0 / 0.1)',
    ]) {
      expect(paintsNothing(layer({ 'background-color': color }))).toBe(false)
    }
    const gradient = 'linear-gradient(rgb(0, 0, 0), rgba(0, 0, 0, 0))'
    expect(paintsNothing(layer({ 'background-image': gradient }))).toBe(false)
  })

  test('a fully transparent background is nothing, however its color is written', () => {
    for (const color of [
      'transparent',
      CLEAR,
      'rgb(0 0 0 / 0)',
      'rgb(255 255 255 / 0%)',
      'oklch(0.5 0.1 200 / 0)',
      'color(srgb 1 0 0 / 0)',
    ]) {
      expect(paintsNothing(layer({ 'background-color': color }))).toBe(true)
    }
  })

  test('a border or outline keeps the pick, unless it has no style, width or color', () => {
    const border = (side: string, style: string, width: string, color = 'rgb(228, 228, 231)') =>
      layer({
        [`border-${side}-style`]: style,
        [`border-${side}-width`]: width,
        [`border-${side}-color`]: color,
      })
    expect(paintsNothing(border('left', 'solid', '1px'))).toBe(false)
    expect(paintsNothing(border('top', 'solid', '0px'))).toBe(true)
    expect(paintsNothing(border('top', 'hidden', '2px'))).toBe(true)
    expect(paintsNothing(border('top', 'solid', '2px', CLEAR))).toBe(true)
    const outline = { 'outline-style': 'auto', 'outline-width': '1px' }
    expect(paintsNothing(layer({ ...outline, 'outline-color': 'rgb(16, 16, 16)' }))).toBe(false)
    expect(paintsNothing(layer({ ...outline, 'outline-color': 'oklch(0 0 0 / 0)' }))).toBe(true)
  })

  test("a shadow keeps the pick; Tailwind's transparent and empty ones are nothing", () => {
    const shadow = (value: string) => paintsNothing(layer({ 'box-shadow': value }))
    const empty = `${CLEAR} 0px 0px 0px 0px`
    expect(shadow('rgba(0, 0, 0, 0.1) 0px 1px 3px 0px')).toBe(false)
    expect(shadow('rgb(228, 228, 231) 0px 0px 0px 1px inset')).toBe(false)
    // shadow-sm: the ring shadows before it are empty, its own isn't.
    expect(shadow(`${empty}, ${empty}, rgba(0, 0, 0, 0.05) 0px 1px 2px 0px`)).toBe(false)
    expect(shadow(`${empty}, oklab(0 0 0 / 0) 0px 0px 0px 0px`)).toBe(true)
    expect(shadow('rgb(255, 255, 255) 0px 0px 0px 0px')).toBe(true)
  })

  test('a backdrop filter keeps the pick: it changes what shows through it', () => {
    expect(paintsNothing(layer({ 'backdrop-filter': 'blur(8px)' }))).toBe(false)
  })

  test("page data that isn't what PAINT_FACTS returns keeps the pick", () => {
    expect(paintsNothing(null)).toBe(false)
    expect(paintsNothing('none')).toBe(false)
    expect(paintsNothing({ ...layer(), style: null })).toBe(false)
    const style = Object.fromEntries(
      Object.entries(layer().style).filter(([name]) => name !== 'box-shadow'),
    )
    expect(paintsNothing({ ...layer(), style })).toBe(false)
    expect(paintsNothing({ ...layer(), overText: 'no' })).toBe(false)
    expect(paintsNothing({ ...layer(), tag: 7 })).toBe(false)
    expect(paintsNothing(layer({ 'background-color': 'currentcolor' }))).toBe(false)
  })
})

describe('topmostDrawn', () => {
  // What DRAWN_INSIDE finds under the pointer inside what a click reaches, topmost first.
  const button = layer({ 'background-color': 'rgb(226, 232, 240)' }, { tag: 'button' })
  const label = layer({}, { tag: 'span', overText: true })
  const empty = layer()

  test('a disabled button is picked over its background, its label over the text', () => {
    expect(topmostDrawn([button])).toBe(0)
    expect(topmostDrawn([label, button])).toBe(0)
  })

  test('the icon in a button is picked', () => {
    expect(topmostDrawn([layer({}, { tag: 'svg', svg: true })])).toBe(0)
  })

  test('an element that paints nothing there is passed over for what it covers', () => {
    // An empty wrapper inside the button, or an empty later sibling over an earlier one.
    expect(topmostDrawn([empty, button])).toBe(1)
    expect(topmostDrawn([empty, label, button])).toBe(1)
    const hidden = layer({ 'background-color': 'red' }, { invisible: true })
    expect(topmostDrawn([hidden, button])).toBe(1)
  })

  test('with nothing drawn there, what the click reaches is picked', () => {
    expect(topmostDrawn([])).toBe(-1)
    // A transparent disabled button, over its padding.
    expect(topmostDrawn([empty, layer({}, { tag: 'button' })])).toBe(-1)
  })

  test("page data that isn't facts draws nothing, and a long or odd answer picks nothing", () => {
    expect(topmostDrawn(null)).toBe(-1)
    expect(topmostDrawn({ 0: button, length: 1 })).toBe(-1)
    expect(topmostDrawn([null, 'button', { ...button, style: null }, button])).toBe(3)
    const clickable = layer({ 'pointer-events': 'auto', 'background-color': 'red' })
    expect(topmostDrawn([clickable, button])).toBe(1)
    expect(topmostDrawn(Array.from({ length: 501 }, () => button))).toBe(-1)
  })
})
