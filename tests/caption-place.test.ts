import { expect, test } from 'bun:test'
import { CAPTION_HEIGHT, CAPTION_WIDTH, captionPlace } from '../src/renderer/src/pick/caption-place'

const view = { width: 1200, height: 800 }
/** Room for the outline's ring around what's pointed at */
const RING = 4

test('a caption sits under what it points at, off the controls beside it', () => {
  const button = { x: 400, y: 300, width: 90, height: 32 }
  const place = captionPlace(button, view)
  expect(place).toEqual({ top: expect.any(Number), left: button.x })
  expect(place.top).toBeGreaterThan(button.y + button.height + RING)
})

test('at the bottom of the view it goes above', () => {
  const button = { x: 400, y: 750, width: 90, height: 32 }
  const place = captionPlace(button, view)
  expect(place).toEqual({ bottom: expect.any(Number), left: button.x })
  expect(place.bottom).toBeGreaterThan(view.height - button.y + RING)
})

test('it stays inside the view', () => {
  const corner = captionPlace({ x: 1150, y: 10, width: 40, height: 40 }, view)
  expect(corner.left).toBeLessThanOrEqual(view.width - CAPTION_WIDTH)
  const whole = captionPlace({ x: 0, y: -20, width: 1200, height: 900 }, view)
  expect(whole.top).toBeGreaterThan(0)
  expect((whole.top ?? 0) + CAPTION_HEIGHT).toBeLessThan(view.height)
})
