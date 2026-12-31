import { expect, test } from 'bun:test'
import { registerBoardIpc } from '../src/main/board-ipc'
import { createWindowMessageRegistrar } from '../src/main/ipc-handler'
import type { ProjectTab } from '../src/main/tab'
import type { ProjectWindow } from '../src/main/window'
import { MAX_FRAMES } from '../src/shared/board'
import { Send } from '../src/shared/ipc'

test('board messages only act from their owning chrome and validate before changing a board', () => {
  const calls: unknown[] = []
  const chrome = {}
  const other = {}
  let board: object | null = {}
  const tab = {
    get boardSession() {
      return board
    },
    boardAddFrame: (...args: unknown[]) => {
      calls.push(args)
    },
    boardSetCamera: (...args: unknown[]) => {
      calls.push(args)
    },
    boardAddPresetFrame: (...args: unknown[]) => {
      calls.push(args)
    },
    boardSelect: (ids: string[]) => {
      calls.push(ids.length)
    },
    boardArrange: (frames: unknown[]) => {
      calls.push(frames.length)
    },
  } as unknown as ProjectTab
  const presets: unknown[] = []
  const win = { win: { webContents: chrome }, activeTab: tab } as ProjectWindow
  type Event = { sender: object; window: boolean }
  const listeners = new Map<string, (event: Event, ...args: unknown[]) => void>()
  const onWindow = createWindowMessageRegistrar<Event, ProjectWindow>(
    (channel, handler) => {
      listeners.set(channel, handler)
    },
    (event) => (event.window ? win : undefined),
  )
  registerBoardIpc(onWindow, {
    create: async () => {},
    open: async () => {},
    openExisting: async () => {},
    recentMenu: () => {},
    promote: async () => {},
    addPreset: (preset) => {
      presets.push(preset)
    },
  })
  const add = listeners.get(Send.boardAddFrame)
  if (!add) throw new Error('Frame handler missing')
  add({ sender: other, window: true }, 'desktop', null)
  add({ sender: chrome, window: false }, 'desktop', null)
  add({ sender: chrome, window: true }, 'invalid', null)
  add({ sender: chrome, window: true }, 'desktop', { x: Number.NaN, y: 0 })
  expect(calls).toEqual([])
  add({ sender: chrome, window: true }, 'desktop', null)
  expect(calls).toEqual([['desktop', null]])
  board = null
  add({ sender: chrome, window: true }, 'mobile', null)
  expect(calls).toHaveLength(1)
  board = {}
  const camera = listeners.get(Send.boardCamera)
  if (!camera) throw new Error('Camera handler missing')
  camera({ sender: chrome, window: true }, { x: 0, y: 0, zoom: 0 })
  camera({ sender: chrome, window: true }, { x: 0, y: 0, zoom: 1 })
  expect(calls).toHaveLength(2)
  // Custom Size… on a board: a size in range is kept for the menus and gets a frame.
  const custom = listeners.get(Send.boardAddCustomFrame)
  if (!custom) throw new Error('Custom frame handler missing')
  custom({ sender: chrome, window: true }, 'Banner', 50, 628)
  expect(presets).toEqual([])
  custom({ sender: chrome, window: true }, ' Banner ', 1200, 628)
  const banner = { name: 'Banner', viewport: '1200x628' }
  expect(presets).toEqual([banner])
  expect(calls).toEqual([['desktop', null], [{ x: 0, y: 0, zoom: 1 }], [banner]])

  // Everything on a full canvas at once, and never more than one holds.
  const select = listeners.get(Send.boardSelect)
  const arrange = listeners.get(Send.boardArrange)
  if (!select || !arrange) throw new Error('Selection handlers missing')
  const all = (count: number) => Array.from({ length: count }, (_, i) => `f${i}`)
  const moves = (count: number) => all(count).map((id) => ({ id, x: 1, y: 1 }))
  calls.length = 0
  for (const count of [MAX_FRAMES, MAX_FRAMES + 1]) {
    select({ sender: chrome, window: true }, all(count))
    arrange({ sender: chrome, window: true }, moves(count))
  }
  expect(calls).toEqual([MAX_FRAMES, MAX_FRAMES])
})
