/**
 * What the window's page is told about its canvas: the whole of it once, and from then on only
 * what changed. A canvas of a thousand frames gets a thousand new thumbnails after a shared file
 * changes, and a message with every frame for each of them would keep Gui busy with nothing else.
 */

import type { BoardFrame, BoardState } from './types'

/** What changed on a canvas since the message before this one (`WindowState.seq`). */
export interface BoardChange {
  /** What changed besides its frames, as it is now */
  now: Partial<Omit<BoardState, 'frames'>>
  /** Frames that came or changed */
  frames: BoardFrame[]
  /** Ids of the frames that went */
  gone: string[]
  /** Every frame's id in order, when they aren't simply those left, then those that came */
  order: string[] | null
}

/** A canvas in a message: whole, or what changed on it. */
export type BoardNews = BoardState | BoardChange | null

// A broken state has none at all: drawn like any other, the window says it can't be.
const isChange = (news: BoardNews): news is BoardChange => !!news && 'gone' in news

/** `before`'s frames with a change's own put in, those that went left out, and new ones last. */
function changedFrames(before: readonly BoardFrame[], change: BoardChange): BoardFrame[] {
  const gone = new Set(change.gone)
  const news = new Map(change.frames.map((frame) => [frame.id, frame]))
  const frames: BoardFrame[] = []
  for (const frame of before) {
    if (gone.has(frame.id)) continue
    frames.push(news.get(frame.id) ?? frame)
    news.delete(frame.id)
  }
  frames.push(...news.values())
  if (!change.order) return frames
  const byId = new Map(frames.map((frame) => [frame.id, frame]))
  return change.order.flatMap((id) => byId.get(id) ?? [])
}

/**
 * What to tell a page that has `before` for it to have `now`. Objects main kept are taken as
 * unchanged, so this compares no frame's fields.
 */
export function boardNews(before: BoardState | null, now: BoardState | null): BoardNews {
  if (!before || !now || before.id !== now.id) return now
  const change: BoardChange = { now: {}, frames: [], gone: [], order: null }
  for (const key of Object.keys(now) as (keyof BoardState)[])
    if (key !== 'frames' && now[key] !== before[key]) Object.assign(change.now, { [key]: now[key] })
  if (now.frames === before.frames) return change
  const had = new Map(before.frames.map((frame) => [frame.id, frame]))
  for (const frame of now.frames) {
    if (had.get(frame.id) !== frame) change.frames.push(frame)
    had.delete(frame.id)
  }
  change.gone = [...had.keys()]
  const frames = changedFrames(before.frames, change)
  if (frames.some((frame, i) => frame.id !== now.frames[i]?.id))
    change.order = now.frames.map((frame) => frame.id)
  return change
}

/**
 * The canvas after `news`, for a page that had `before`. What didn't change is the same object
 * as before, all of it when nothing did, so React draws only what changed.
 */
export function boardAfter(before: BoardState | null, news: BoardNews): BoardState | null {
  if (!isChange(news)) return news
  if (!before) return null
  const reframed = news.frames.length > 0 || news.gone.length > 0 || news.order !== null
  if (!reframed && !Object.keys(news.now).length) return before
  return {
    ...before,
    ...news.now,
    frames: reframed ? changedFrames(before.frames, news) : before.frames,
  }
}

/** Whether a page that missed the message before this one can still take it. */
export const standsAlone = (news: BoardNews) => !isChange(news)
