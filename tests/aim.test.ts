import { describe, expect, test } from 'bun:test'
import { Places, partsInView } from '../src/renderer/src/chat/aim'
import { ANSWER_AFTER_MS } from '../src/shared/types'

// Which presses on a waiting card were meant for it (src/renderer/src/chat/aim.ts). A card's Allow
// is 100 × 28 here, and named by its card.

const allow = (top: number) => ({ left: 200, right: 300, top, bottom: top + 28 })
type Shot = Record<string, ReturnType<typeof allow>>
const places = (...shots: [at: number, shot: Shot][]) => {
  const kept = new Places<string>()
  for (const [at, shot] of shots) kept.record(at, new Map(Object.entries(shot)))
  return kept
}
/** The middle of an Allow at `top` */
const on = (top: number) => [250, top + 14] as const

describe('a press on a waiting card', () => {
  test('counts once it has been on screen for half a second', () => {
    const page = places([0, {}], [1000, { build: allow(400) }])
    expect(page.meant('build', ...on(400), 1000)).toBe(false)
    expect(page.meant('build', ...on(400), 1000 + ANSWER_AFTER_MS - 1)).toBe(false)
    expect(page.meant('build', ...on(400), 1000 + ANSWER_AFTER_MS)).toBe(true)
    expect(page.meant('build', ...on(400), 90_000)).toBe(true)
  })

  test('counts for nothing before anything is known', () => {
    expect(places().meant('build', ...on(400), 5000)).toBe(false)
  })

  test('isn’t for a second card that pushed the first one up from under the pointer', () => {
    const page = places(
      [0, { build: allow(400) }],
      [1000, { build: allow(390), remove: allow(526) }],
      [1100, { build: allow(264), remove: allow(400) }],
    )
    for (const after of [60, 240, 420, 499])
      expect(page.meant('remove', ...on(400), 1000 + after)).toBe(false)
    // The first one, where it is now, had been there to see all along.
    expect(page.meant('build', ...on(264), 1300)).toBe(true)
    expect(page.meant('remove', ...on(400), 1100 + ANSWER_AFTER_MS)).toBe(true)
  })

  test('isn’t for a card known for long that slid under the pointer as another was answered', () => {
    const page = places(
      [0, { build: allow(200), remove: allow(336) }],
      [1000, { remove: allow(200) }],
    )
    expect(page.meant('remove', ...on(200), 1300)).toBe(false)
    expect(page.meant('remove', ...on(200), 1000 + ANSWER_AFTER_MS)).toBe(true)
  })

  test('counts at once on the next card, where that was all along or where nothing was', () => {
    const page = places(
      [0, { build: allow(200), remove: allow(336) }],
      [1000, { remove: allow(200) }],
      [1100, { remove: allow(290) }],
      [1200, { remove: allow(336) }],
    )
    expect(page.meant('remove', ...on(336), 1250)).toBe(true)
    expect(page.meant('remove', ...on(290), 1150)).toBe(true)
  })

  test('counts on a card that moves up line by line as a reply streams', () => {
    const lines = Array.from({ length: 20 }, (_, line): [number, Shot] => [
      line * 150,
      { build: allow(400 - line * 20) },
    ])
    expect(places(...lines).meant('build', ...on(20), 19 * 150 + 10)).toBe(true)
  })

  test('isn’t for what comes back into view under the pointer', () => {
    const page = places([0, { build: allow(400) }], [1000, {}], [3000, { build: allow(400) }])
    expect(page.meant('build', ...on(400), 3300)).toBe(false)
    expect(page.meant('build', ...on(400), 3000 + ANSWER_AFTER_MS)).toBe(true)
  })

  test('goes by when it was made, not when a busy page hears of it', () => {
    const page = places(
      [0, { build: allow(400) }],
      [1000, { build: allow(264), remove: allow(400) }],
    )
    page.record(2900, new Map([['remove', allow(400)]]))
    expect(page.meant('remove', ...on(400), 1300)).toBe(false)
  })

  test('counts beside other buttons, not on where one of them reaches', () => {
    const left = { left: 90, right: 192, top: 400, bottom: 428 }
    const right = { left: 308, right: 400, top: 400, bottom: 428 }
    const page = places([0, { left, build: allow(400), right }])
    expect(page.meant('build', 200, 414, 900)).toBe(true)
    expect(page.meant('build', 300, 414, 900)).toBe(true)
    expect(page.meant('build', 192, 414, 900)).toBe(false)
    expect(page.meant('build', 308, 414, 900)).toBe(false)
  })

  test('counts on a card that waited long, just as something else changes', () => {
    const page = places([0, { build: allow(400) }], [60_000, { build: allow(380) }])
    expect(page.meant('build', ...on(380), 60_100)).toBe(true)
  })
})

test('what was where long ago isn’t kept, but for what still holds', () => {
  const page = places([0, { build: allow(400) }])
  for (let at = 10_000; at < 20_000; at += 10) page.record(at, new Map([['build', allow(400)]]))
  expect(page.meant('build', ...on(400), 20_000)).toBe(true)
  // Half a second before this, nothing is known any more.
  expect(page.meant('build', ...on(400), 10_000)).toBe(false)
})

describe('the parts of a long list that are in view', () => {
  const none = () => false
  /** Parts 500 high, 12 apart, the list scrolled up by `scrolled`; a hidden one has no box. */
  const list = (count: number, scrolled: number, hidden: (part: number) => boolean = none) => {
    let measured = 0
    const inView: unknown[] = []
    const children = Array.from({ length: count }, (_, part) => {
      const top = part * 512 - scrolled
      const child = {
        getBoundingClientRect: () => {
          measured++
          return hidden(part)
            ? { width: 0, top: 0, bottom: 0 }
            : { width: 300, top, bottom: top + 500 }
        },
      }
      if (!hidden(part) && top + 500 > 50 && top < 650) inView.push(child)
      return child
    })
    const list = { children } as unknown as Element
    const parts: unknown[] = partsInView(list, { top: 50, bottom: 650 })
    return { parts, inView, measured }
  }

  test('are all found, wherever it’s scrolled to', () => {
    for (const hidden of [none, (part: number) => part % 7 < 3 || (part > 20 && part < 28)])
      for (let scrolled = -900; scrolled < 22_000; scrolled += 37) {
        const { parts, inView } = list(40, scrolled, hidden)
        expect(parts).toEqual(expect.arrayContaining(inView))
      }
  })

  test('are found without a look at every other: a frame has no time for it', () => {
    for (const hidden of [none, (part: number) => part % 4 > 0]) {
      const { parts, inView, measured } = list(2000, 500_000, hidden)
      expect(inView.length).toBeGreaterThan(0)
      expect(parts.length).toBeLessThan(12)
      expect(measured).toBeLessThan(50)
    }
  })
})
