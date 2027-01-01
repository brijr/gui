import { expect, test } from 'bun:test'
import type { BoardSession } from '../src/main/board-session'
import { mergeLayout, nextFrameName, sameLayout, takeBack } from '../src/main/canvas-layout'
import { boardLayout } from '../src/main/canvas-undo'
import type { BoardFrameLayout, BoardManifest } from '../src/shared/board'

const frame = (id: string, x: number, more: Partial<BoardFrameLayout> = {}): BoardFrameLayout => ({
  id,
  name: id,
  x,
  y: 0,
  width: 1440,
  height: 900,
  ...more,
})

const manifest = (
  frames: BoardFrameLayout[],
  more: Partial<BoardManifest> = {},
): BoardManifest => ({
  version: 1,
  name: 'Canvas',
  createdAt: 1,
  frames,
  sections: [],
  camera: null,
  ...more,
})

test('undoing a turn takes back its moves and frames, and keeps the user’s later ones', () => {
  // Before the turn: a and b. The turn moved a, made c and deleted d.
  const before = manifest([frame('a', 0), frame('b', 2000), frame('d', 4000, { name: 'Kept' })])
  const after = manifest([frame('a', 9000), frame('b', 2000), frame('c', 6000)])
  // Since: the user moved b, and added e. The board took in the pages the undo put back: c is
  // gone, d is back where the board placed it, named for its file.
  const now = manifest([frame('a', 9000), frame('b', 3000), frame('e', 8000), frame('d', 12000)], {
    camera: { x: 5, y: 6, zoom: 0.5 },
  })
  const merged = mergeLayout(now, after, before)
  expect(merged.frames).toEqual([
    frame('a', 0),
    frame('b', 3000),
    frame('e', 8000),
    frame('d', 4000, { name: 'Kept' }),
  ])
  expect(merged.camera).toEqual({ x: 5, y: 6, zoom: 0.5 })
})

test('a frame the user moved after the turn stays where they put it', () => {
  const before = manifest([frame('a', 0)])
  const after = manifest([frame('a', 9000, { width: 390 })])
  const now = manifest([frame('a', 500, { width: 390 })])
  // Its place is the user's; its size is still the turn's, which goes back.
  expect(mergeLayout(now, after, before).frames).toEqual([frame('a', 500)])
})

test('redo brings back frames the board placed anew where the turn had them', () => {
  const before = manifest([])
  const after = manifest([frame('a', 100, { name: 'Hero' })], {
    sections: [{ id: 'ideas', name: 'Ideas', frames: ['a'] }],
  })
  const now = manifest([frame('a', 0)])
  const merged = mergeLayout(now, before, after)
  expect(merged.frames).toEqual([frame('a', 100, { name: 'Hero' })])
  expect(merged.sections).toEqual([{ id: 'ideas', name: 'Ideas', frames: ['a'] }])
})

test('sections follow the same rule', () => {
  const before = manifest([frame('a', 0), frame('b', 2000)], {
    sections: [{ id: 's', name: 'One', frames: ['a'] }],
  })
  const after = manifest([frame('a', 0), frame('b', 2000)], {
    sections: [
      { id: 's', name: 'Two', frames: ['a', 'b'] },
      { id: 'new', name: 'New', frames: ['b'] },
    ],
  })
  const now = manifest([frame('a', 0), frame('b', 2000)], {
    sections: [
      { id: 's', name: 'Renamed by the user', frames: ['a', 'b'] },
      { id: 'new', name: 'New', frames: ['b'] },
    ],
  })
  expect(mergeLayout(now, after, before).sections).toEqual([
    { id: 's', name: 'Renamed by the user', frames: ['a'] },
  ])
})

test('a frame that came back into its section is no change of the user’s to it', () => {
  const frames = [frame('a', 0), frame('b', 2000), frame('c', 4000)]
  const section = (...ids: string[]) => ({
    sections: [{ id: 's', name: 'S', frames: ids }],
  })
  const before = manifest(frames, section('a', 'b', 'c'))
  // The turn deleted b, and took c out of the section.
  const after = manifest([frames[0], frames[2]], section('a'))
  // The undo put b back, which the board had kept a place for in the section.
  const now = manifest(frames, section('a', 'b'))
  expect(mergeLayout(now, after, before).sections).toEqual(before.sections)
  // One the user put in the section since stays, beside those that come back.
  const more = manifest([...frames, frame('d', 6000)], section('a', 'b', 'd'))
  expect(mergeLayout(more, after, before).sections).toEqual(section('a', 'd', 'b', 'c').sections)
})

test('a frame put in a section that goes is back in the one it was in', () => {
  const [a, b] = [frame('a', 0), frame('b', 2000)]
  const s = (id: string, ...frames: string[]) => ({ id, name: id, frames })
  const before = manifest([a, b], { sections: [s('old', 'a', 'b')] })
  // The turn made a section of a, and the user put b in it.
  const after = manifest([a, b], { sections: [s('old', 'b'), s('new', 'a')] })
  const now = manifest([a, b], { sections: [s('new', 'a', 'b')] })
  const undone = mergeLayout({ ...now, sections: [...now.sections, s('old')] }, after, before)
  expect(undone.sections).toEqual(before.sections)
})

test('fifty turns are undone with one look at their versions', async () => {
  const at = (x: number) => manifest([frame('a', x)])
  let [now, reads] = [at(50), 0]
  const board = {
    has: () => true,
    relayout: async (change: (now: BoardManifest) => BoardManifest) => {
      now = change(now)
    },
  }
  const checkpoints = {
    read: async (shas: string[]) => {
      reads++
      return new Map(shas.map((sha) => [sha, JSON.stringify(at(Number(sha)))]))
    },
  }
  const turns = Array.from({ length: 50 }, (_, i) => ({ before: `${i}`, after: `${i + 1}` }))
  const layout = boardLayout(board as unknown as BoardSession, checkpoints, () => true)
  await layout.restore(turns, '50')
  expect([now.frames[0].x, reads]).toEqual([0, 1])
})

test('a section that comes back has its frames that are in none', () => {
  const frames = [frame('a', 0), frame('b', 2000)]
  const s = (id: string, ...frames: string[]) => ({ id, name: id, frames })
  const as = (...sections: ReturnType<typeof s>[]) => manifest(frames, { sections })
  // The turn put the user's in one of its own, which they removed.
  expect(mergeLayout(as(), as(s('its', 'a', 'b')), as(s('mine', 'a', 'b'))).sections).toEqual([
    s('mine', 'a', 'b'),
  ])
  // Someone else removed one as the user made another of one of its frames: neither is undone.
  const both = mergeLayout(as(), as(s('old', 'a', 'b')), as(s('old', 'b'), s('mine', 'a')))
  expect(both.sections).toEqual([s('mine', 'a')])
  // Nor is one taken out of a section that's still as it was.
  const out = mergeLayout(as(s('mine', 'b')), as(s('mine', 'a', 'b')), as(s('mine', 'a', 'b')))
  expect(out.sections).toEqual([s('mine', 'b')])
  // One of them in another by now stays there.
  const moved = mergeLayout(as(s('new', 'a')), as(s('its', 'a', 'b')), as(s('mine', 'a', 'b')))
  expect(moved.sections).toEqual([s('new', 'a'), s('mine', 'b')])
})

test('a change of the user’s taken back is only that change, and not what others did since', () => {
  const s = (id: string, name: string, ...frames: string[]) => ({ id, name, frames })
  const [a, b, c, d] = [frame('a', 0), frame('b', 2000), frame('c', 4000), frame('d', 6000)]
  // The user moved a and b, made c and its section, and deleted d and its section.
  const before = manifest([d, a, b], { sections: [s('gone', 'Gone', 'd'), s('s', 'S', 'a')] })
  const after = manifest([frame('a', 50), frame('b', 2050), c], {
    sections: [s('s', 'S', 'a'), s('new', 'New', 'c')],
  })
  expect(takeBack(after, before, after)).toEqual(before)
  // A page came since: it stays, and all the rest is as it was.
  const more = manifest([...after.frames, frame('e', 8000)], { sections: after.sections })
  const { frames, sections } = takeBack(more, before, after)
  expect(frames).toEqual([a, b, frame('e', 8000), d])
  expect(sections).toEqual([s('s', 'S', 'a'), s('gone', 'Gone', 'd')])
  // Someone moved b, named c and its section, and put d back elsewhere in a section of that id.
  const theirs = manifest(
    [frame('a', 50, { name: 'Theirs' }), frame('b', 1), { ...c, name: 'Theirs' }, frame('d', 9)],
    { sections: [s('s', 'S', 'a'), s('new', 'Theirs', 'c'), s('gone', 'Theirs', 'd')] },
  )
  expect(takeBack(theirs, before, after)).toEqual({
    ...theirs,
    frames: [frame('a', 0, { name: 'Theirs' }), ...theirs.frames.slice(1)],
  })
})

test('the camera alone is no change to the layout', () => {
  const a = manifest([frame('a', 0)])
  expect(sameLayout(a, { ...a, camera: { x: 1, y: 2, zoom: 1 } })).toBe(true)
  expect(sameLayout(a, manifest([frame('a', 1)]))).toBe(false)
  expect(sameLayout(null, a)).toBe(false)
})

test('new frames take the next number past every one in use', () => {
  expect(nextFrameName('Desktop', [])).toBe('Desktop')
  expect(nextFrameName('Desktop', [{ name: 'Desktop' }])).toBe('Desktop 2')
  // Desktop, Desktop 2, Desktop 3, then 2 deleted: never Desktop 3 again.
  expect(nextFrameName('Desktop', [{ name: 'Desktop' }, { name: 'Desktop 3' }])).toBe('Desktop 4')
  expect(nextFrameName('Mobile', [{ name: 'Mobile copy' }, { name: 'Mobiles' }])).toBe('Mobile')
})
