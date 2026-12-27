import { expect, test } from 'bun:test'
import { maxFloatingSize, PANEL_MARGIN } from '../src/main/chat-presentation'

// The floating chat's largest size over the part of the window it may cover.

const area = (height: number) => ({ x: 0, y: 40, width: 1200, height })
const LEAST = 320

test('in a tall window it fills the area it has, between its margins', () => {
  expect(maxFloatingSize(1200, area(900), LEAST)).toEqual({
    width: 1200 - PANEL_MARGIN * 2,
    height: 900 - PANEL_MARGIN * 2,
  })
})

test('in a short window it leaves the top of the page in sight', () => {
  expect(maxFloatingSize(1200, area(600), LEAST).height).toBeLessThanOrEqual(600 - 200)
  // Never smaller than it can be, nor larger than what there is.
  expect(maxFloatingSize(1200, area(400), LEAST).height).toBe(LEAST)
  expect(maxFloatingSize(1200, area(300), LEAST).height).toBe(300 - PANEL_MARGIN * 2)
})

test('growing the window never makes it smaller', () => {
  const heights = Array.from(
    { length: 60 },
    (_, i) => maxFloatingSize(1200, area(300 + i * 10), LEAST).height,
  )
  expect(heights).toEqual(heights.toSorted((a, b) => a - b))
})
