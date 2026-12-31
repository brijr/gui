import { describe, expect, test } from 'bun:test'
import { followState } from '../src/renderer/src/lib/follow-state'
import { boardAfter, boardNews } from '../src/shared/board-feed'
import type { BoardFrame, BoardState, WindowNews, WindowState } from '../src/shared/types'

const frame = (id: string, version = 1): BoardFrame => ({
  id,
  name: id,
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  version,
  captured: false,
  rendering: false,
})
const board = (frames: BoardFrame[], more: Partial<BoardState> = {}): BoardState => ({
  id: 'canvas',
  name: 'Canvas',
  frames,
  sections: [],
  selection: [],
  open: null,
  camera: null,
  thumbs: 'gui-thumb://canvas',
  canUndo: false,
  canRedo: false,
  ...more,
})
const many = (count: number) => Array.from({ length: count }, (_, i) => frame(`frame-${i}`))
const captured = (state: BoardState, at: number): BoardState => ({
  ...state,
  frames: state.frames.map((each, i) =>
    i === at ? { ...each, version: each.version + 1, captured: true } : each,
  ),
})

describe('what a page is told of its canvas', () => {
  test('a new thumbnail costs the same on a canvas of 1,000 frames as on one of 10', () => {
    const size = (count: number) => {
      const ids = many(count).map((each) => each.id)
      const before = board(many(count), {
        selection: ids,
        sections: [{ id: 'all', name: 'All', frames: ids }],
      })
      return JSON.stringify(boardNews(before, captured(before, 5))).length
    }
    expect(size(1000)).toBe(size(10))
    expect(size(1000)).toBeLessThan(500)
  })

  test('a page puts together exactly the canvas main has, whatever changed', () => {
    // A fixed run of numbers, so a failure comes back.
    let seed = 7
    const next = (below: number) => {
      seed = (seed * 48271) % 2147483647
      return seed % below
    }
    let now = board(many(8))
    let page: BoardState | null = now
    for (let step = 0; step < 500; step++) {
      const frames = [...now.frames]
      const at = next(Math.max(1, frames.length))
      const what = next(7)
      if (what === 0) frames.splice(at, 1)
      else if (what === 1) frames.push(frame(`new-${step}`))
      else if (what === 2) frames.splice(at, 0, frame(`new-${step}`))
      else if (what === 3) frames.reverse()
      else if (what === 4 && frames[at])
        frames[at] = { ...frames[at], version: frames[at].version + 1 }
      now = {
        ...now,
        frames,
        ...(what === 5 ? { selection: frames.slice(0, at).map((each) => each.id) } : {}),
        ...(what === 6 ? { camera: at ? { x: at, y: 0, zoom: 1 } : null, canUndo: at > 2 } : {}),
      }
      page = boardAfter(page, structuredClone(boardNews(page, now)))
      expect(page).toEqual(now)
      // The page's own objects are what main compares with from here on.
      if (page) now = page
    }
  })

  test('what didn’t change stays the same object, and all of it when nothing did', () => {
    const before = board(many(3), { selection: ['frame-0'] })
    const after = boardAfter(before, boardNews(before, captured(before, 1)))
    expect(after?.frames[0]).toBe(before.frames[0])
    expect(after?.frames[1]).not.toBe(before.frames[1])
    expect(after?.selection).toBe(before.selection)
    expect(boardAfter(before, boardNews(before, { ...before }))).toBe(before)
  })

  test('another canvas, and none, are told whole', () => {
    const before = board(many(2))
    const other = board(many(1), { id: 'other' })
    expect(boardNews(before, other)).toBe(other)
    expect(boardNews(before, null)).toBeNull()
    expect(boardNews(null, before)).toBe(before)
  })
})

describe('the window’s state on its page', () => {
  /** Main's end: messages arrive when `deliver` says, answers when `answer` does. */
  function main() {
    let state = { seq: 0, board: board(many(3)), maximized: false } as WindowState
    let sent: BoardState | null = null
    let hear: (news: WindowNews) => void = () => {}
    const wire: WindowNews[] = []
    const asked: (() => void)[] = []
    return {
      asks: () => asked.length,
      state: () => state,
      change(patch: Partial<WindowState>) {
        state = { ...state, ...patch, seq: state.seq + 1 }
        wire.push(structuredClone({ ...state, board: boardNews(sent, state.board) }))
        sent = state.board
      },
      deliver(count = wire.length) {
        for (const news of wire.splice(0, count)) hear(news)
      },
      lose: () => wire.splice(0),
      async answer() {
        for (const give of asked.splice(0)) give()
        await new Promise((done) => setTimeout(done, 0))
      },
      api: {
        onState(cb: (news: WindowNews) => void) {
          hear = cb
          return () => {
            hear = () => {}
          }
        },
        getState: () =>
          new Promise<WindowState>((resolve) => {
            const whole = structuredClone(state)
            asked.push(() => resolve(whole))
          }),
      },
    }
  }

  test('changes that come before and after the first answer all land', async () => {
    const from = main()
    let shown: WindowState | null = null
    from.change({})
    from.deliver()
    const stop = followState(from.api, (state) => {
      shown = state
    })
    from.change({ board: captured(from.state().board as BoardState, 0) })
    from.deliver()
    expect(shown).toBeNull()
    await from.answer()
    expect(shown as unknown).toEqual(from.state())
    from.change({ board: captured(from.state().board as BoardState, 2), maximized: true })
    from.deliver()
    expect(shown as unknown).toEqual(from.state())
    expect(from.asks()).toBe(0)
    stop()
  })

  test('a page that missed a message asks for the whole state, and is right again', async () => {
    const from = main()
    let shown: WindowState | null = null
    from.change({})
    const stop = followState(from.api, (state) => {
      shown = state
    })
    await from.answer()
    from.change({ board: captured(from.state().board as BoardState, 0) })
    from.lose()
    from.change({ board: captured(from.state().board as BoardState, 1) })
    from.deliver()
    expect(from.asks()).toBe(1)
    await from.answer()
    expect(shown as unknown).toEqual(from.state())
    stop()
  })

  test('a state that can’t be drawn gets as far as the drawing, which says so', async () => {
    let send: (news: WindowNews) => void = () => {}
    const shown: unknown[] = []
    const stop = followState(
      {
        getState: () => new Promise(() => {}),
        onState: (heard) => {
          send = heard
          return () => {}
        },
      },
      (state) => shown.push(state),
    )
    send({ tabs: null } as unknown as WindowNews)
    expect(shown).toEqual([{ tabs: null }])
    stop()
  })

  test('a late answer doesn’t take the page back', async () => {
    const from = main()
    let shown: WindowState | null = null
    const stop = followState(from.api, (state) => {
      shown = state
    })
    from.change({ board: null, maximized: true })
    from.deliver()
    await from.answer()
    expect(shown as unknown).toEqual(from.state())
    stop()
  })
})
