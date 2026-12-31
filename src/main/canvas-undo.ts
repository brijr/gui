import { BOARD_MANIFEST, parseManifest } from '../shared/board'
import { writeManifest } from './board'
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
  const at = async (sha: string) => {
    const text = await checkpoints.read(sha, BOARD_MANIFEST)
    return text === null ? null : parseManifest(text, board.name)
  }
  return {
    path: BOARD_MANIFEST,
    save: () => board.save(),
    changed: async (from, to) => !sameLayout(...(await Promise.all([at(from), at(to)]))),
    restore: async (from, to) => {
      const [before, after] = await Promise.all([at(from), at(to)])
      if (!after || !current()) return
      // Pending moves and pans land first, so they're in `now` rather than written over it.
      await board.save()
      const now = board.whole
      const merged = mergeLayout(now, before ?? { ...now, frames: [], sections: [] }, after)
      if (!sameLayout(merged, now) && current()) await writeManifest(board.root, merged)
    },
  }
}
