import { expect, test } from 'bun:test'
import { describeIgnoredPages } from '../src/main/board-tool-workflow'
import { describeBoard, listFrames, type PromptBoard } from '../src/main/prompt'

// What an agent reads about a canvas: whole up to 60 frames, and small however many there are.

function canvas(count: number, more: Partial<PromptBoard> = {}): PromptBoard {
  const frames = Array.from({ length: count }, (_, i) => ({
    id: `pricing-${i + 1}`,
    name: `Pricing ${i + 1}`,
    width: 1440,
    height: 900,
    x: (i % 60) * 1520,
    y: Math.floor(i / 60) * 980,
  }))
  return {
    name: 'Shop',
    frames,
    sections: [{ id: 'first', name: 'First', frames: frames.slice(0, 10).map(({ id }) => id) }],
    selection: [],
    open: null,
    ...more,
  }
}

const lines = (text: string) => text.split('\n').filter((line) => line.startsWith('- '))

test('a canvas of 60 frames is told whole, in a prompt and in the list', () => {
  const board = canvas(60)
  expect(lines(describeBoard(board))).toHaveLength(60)
  expect(lines(describeBoard(board))[1]).toBe(
    '- pricing-2 "Pricing 2" frames/pricing-2.html, 1440×900 at (1520, 0)',
  )
  expect(lines(listFrames(board, {}))).toEqual(lines(describeBoard(board)))
})

test('what every message carries about a canvas doesn’t grow with its frames past 60', () => {
  const size = (count: number) => describeBoard(canvas(count)).length
  expect(size(1000)).toBeLessThan(size(60) / 8)
  expect(size(2000)).toBeLessThan(size(1000) + 20)
  // Those the message is about are told as ever, up to as many as a canvas of 60 has.
  const some = describeBoard(canvas(1000, { selection: ['pricing-900'], open: 'pricing-3' }))
  expect(lines(some)).toEqual([
    '- pricing-3 "Pricing 3" frames/pricing-3.html, 1440×900 at (3040, 0) [open in the preview]',
    '- pricing-900 "Pricing 900" frames/pricing-900.html, 1440×900 at (89680, 13720) [selected]',
  ])
  const all = canvas(1000)
  const everything = describeBoard({ ...all, selection: all.frames.map(({ id }) => id) })
  expect(lines(everything)).toHaveLength(60)
  expect(everything).toContain('and 940 more')
})

test('the list of a big canvas comes in short parts, and only what’s asked for', () => {
  const board = canvas(500, { selection: ['pricing-41'] })
  const first = listFrames(board, {})
  expect(lines(first)).toHaveLength(200)
  expect(first.length).toBeLessThan(12_000)
  const seen = new Set<string>()
  let from: number | undefined
  for (let part = 0; part < 3; part++) {
    const text = listFrames(board, { from })
    for (const line of lines(text)) seen.add(line.split(' ')[1])
    from = Number(/`from: (\d+)`/.exec(text)?.[1])
  }
  expect(seen.size).toBe(500)
  expect(from).toBeNaN()
  expect(lines(listFrames(board, { section: 'first' }))).toHaveLength(10)
  expect(lines(listFrames(board, { selected: true }))).toEqual([
    '- pricing-41 "Pricing 41" 1440×900 at (60800, 0) [selected]',
  ])
  expect(lines(listFrames(board, { find: 'Pricing 49' }))).toHaveLength(11)
  expect(listFrames(board, { find: 'about' })).toContain('0 of its 500 frames match')
  const past = listFrames(board, { from: 501 })
  expect(past).toContain('There are none from 501 on: `from` goes up to 500.')
  expect(past).not.toContain('These are')
})

test('a folder of strange files is told of in a few lines', () => {
  const pages = Array.from({ length: 5000 }, (_, i) => ({
    file: `Page ${i}.html`,
    reason: i % 2 ? ('name' as const) : ('full' as const),
  }))
  const told = describeIgnoredPages(pages, new Set())
  expect(told.length).toBeLessThan(6000)
  expect(told).toContain('and 2440 more')
})
