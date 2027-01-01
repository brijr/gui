import {
  BOARD_MANIFEST,
  type BoardManifest,
  byId,
  cleanSections,
  parseManifest,
} from '../shared/board'
import type { BoardSession } from './board-session'
import { mergeLayout, sameLayout } from './canvas-layout'
import type { BoardLayout } from './chat'
import type { Checkpoints } from './checkpoints'

/**
 * A canvas's `canvas.json` in undo and redo (chat.ts `BoardLayout`): read at each checkpoint, and
 * merged onto the board as it is (`mergeLayout`) once that has the pages the restore put back.
 */
export function boardLayout(
  board: BoardSession,
  checkpoints: Pick<Checkpoints, 'read'>,
  current: () => boolean,
): BoardLayout {
  /** The layout at each of these checkpoints, all read at once: undoing many turns asks for many. */
  const read = async (...shas: (string | null | undefined)[]) => {
    const there = shas.filter((sha) => typeof sha === 'string')
    const texts = await checkpoints.read(there, BOARD_MANIFEST)
    return (sha: string | null = null) => {
      const text = texts.get(sha ?? '')
      return text === undefined ? null : parseManifest(text, board.name)
    }
  }
  return {
    path: BOARD_MANIFEST,
    save: () => board.save(),
    changed: async (from, to) => {
      const at = await read(from, to)
      return !sameLayout(at(from), at(to))
    },
    restore: async (turns, from, redo) => {
      const at = await read(from, redo, ...turns.flatMap(({ before, after }) => [before, after]))
      const [was, point] = [at(from), at(redo)]
      const layouts = turns.map(({ before, after }) => [at(before), at(after)])
      if ((redo !== undefined && !point) || !current()) return
      // One turn after the other, the last one first: what the user did between them stays.
      const without = (layout: BoardManifest) => {
        let now = layout
        for (const [before, after] of layouts.toReversed())
          if (before && after) now = mergeLayout(now, after, before)
        return now
      }
      await board.relayout((now) => {
        const next = point ? mergeLayout(now, without(point), point) : without(now)
        const to = point ?? layouts[0]?.[0]
        if (!to || !was) return next
        // A frame deleted before this, or by it, whose page is back all the same is as it was too.
        const [had, has] = [byId(was.frames), byId(next.frames)]
        const frames = to.frames.filter(({ id }) => !board.has(id) || (had.has(id) && has.has(id)))
        return mergeLayout(
          next,
          { ...to, frames, sections: cleanSections(to.sections, frames) },
          to,
        )
      })
    },
  }
}
