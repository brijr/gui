import { describe, expect, test } from 'bun:test'
import { meantStop } from '../src/renderer/src/chat/late-stop'
import { ANSWER_AFTER_MS } from '../src/shared/types'

// Which presses on Send were for the Stop that stood there (src/renderer/src/chat/late-stop.ts).

const gone = { box: { left: 330, right: 358, top: 490, bottom: 518 }, at: 1000 }

describe('a press where Stop was', () => {
  test('is for Stop for half a second after it went', () => {
    for (const after of [0, 100, 300, ANSWER_AFTER_MS - 1])
      expect(meantStop(gone, 344, 504, 1000 + after)).toBe(true)
    expect(meantStop(gone, 344, 504, 1000 + ANSWER_AFTER_MS)).toBe(false)
  })

  test('is for Send beside it, on every side', () => {
    for (const [x, y] of [
      [329, 504],
      [359, 504],
      [344, 489],
      [344, 519],
    ])
      expect(meantStop(gone, x, y, 1100)).toBe(false)
  })

  test('is for Send where no Stop has been', () => {
    expect(meantStop(null, 344, 504, 1100)).toBe(false)
  })
})
