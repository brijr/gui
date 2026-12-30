import { expect, test } from 'bun:test'
import { recents } from '../src/renderer/src/app/recents'
import type { RecentBoard, RecentProject } from '../src/shared/types'

// The start screen's one list of projects and canvases (src/renderer/src/app/recents.ts).

const HOUR = 3600_000
const project = (name: string, over: Partial<RecentProject> = {}): RecentProject => ({
  root: `/Users/someone/Projects/${name}`,
  name,
  openedAt: 1,
  chat: null,
  ...over,
})
const canvas = (name: string, over: Partial<RecentBoard> = {}): RecentBoard => ({
  id: name,
  name,
  usedAt: 1,
  open: false,
  pictures: [],
  folder: null,
  missing: false,
  ...over,
})
const list = (recent: RecentProject[], recentBoards: RecentBoard[] | null) =>
  recents({ recent, recentBoards, home: '/Users/someone' })

test('projects and canvases are one list, what’s open first and then the last one left', () => {
  const now = Date.now()
  const items = list(
    [
      // Opened last, but left long ago.
      project('opened-last', { openedAt: now - HOUR, usedAt: now - 30 * HOUR }),
      project('left-last', { openedAt: now - 90 * HOUR, usedAt: now - 2 * HOUR }),
      project('open', { openedAt: now - 99 * HOUR, usedAt: now - 99 * HOUR, open: true }),
    ],
    [
      canvas('edited', { usedAt: now - 3 * HOUR }),
      canvas('open canvas', { usedAt: now - HOUR, open: true }),
    ],
  )
  expect(items.map((item) => [item.name, item.when])).toEqual([
    ['open canvas', 'Open now'],
    ['open', 'Open now'],
    ['left-last', '2 hours ago'],
    ['edited', '3 hours ago'],
    ['opened-last', 'yesterday'],
  ])
})

test('a tile has the last message, the folder and the picture, as far as there are any', () => {
  const [chatted, bare] = list(
    [
      project('chatted', {
        usedAt: 3,
        chat: { prompt: '  make it blue\n', at: 2 },
        picture: 'gui-thumb://project/0a?v=1',
      }),
      project('bare', { usedAt: 2, chat: { prompt: ' ', at: 2 } }),
    ],
    null,
  )
  expect(chatted).toMatchObject({
    said: 'make it blue',
    folder: '~/Projects/chatted',
    pictures: ['gui-thumb://project/0a?v=1'],
  })
  expect(bare).toMatchObject({ said: null, folder: '~/Projects/bare', pictures: [] })
})

test('a canvas says when its folder is gone, and has a name without one', () => {
  const [gone, unnamed] = list(
    [],
    [
      canvas('gone', { usedAt: 3, missing: true, folder: '/Users/someone/Design/gone' }),
      canvas(' ', { usedAt: 2 }),
    ],
  )
  expect(gone).toMatchObject({ when: 'Moved or deleted', missing: true, folder: '~/Design/gone' })
  expect(unnamed).toMatchObject({ name: 'Untitled canvas', folder: null })
})
