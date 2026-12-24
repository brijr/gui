import {
  type BoardFrameLayout,
  isCanvasManifest,
  overlaps,
  parseManifest,
  placeFrame,
} from '../shared/board'

/**
 * A canvas in a git repo is changed in two places at once like any other file there, and a
 * `git pull` that can't merge the two leaves both in its `canvas.json`, between conflict
 * markers. That isn't JSON, but nothing in it is lost: both versions are there to put together.
 */

/**
 * The two versions in a file git left with conflict markers, `<<<<<<<` to `=======` and on to
 * `>>>>>>>`; null for a file with none, or with markers cut short. What both started from
 * (`|||||||`, when the user has git write it) is left out.
 */
export function conflictSides(text: string): [string, string] | null {
  const sides: [string[], string[]] = [[], []]
  let at: 'both' | 'first' | 'base' | 'second' = 'both'
  let found = false
  for (const line of text.split(/\r?\n/)) {
    if (at === 'both' && /^<{7}( |$)/.test(line)) at = 'first'
    else if (at === 'first' && /^\|{7}( |$)/.test(line)) at = 'base'
    else if ((at === 'first' || at === 'base') && /^={7}$/.test(line)) at = 'second'
    else if (at === 'second' && /^>{7}( |$)/.test(line)) {
      at = 'both'
      found = true
    } else {
      if (at === 'both' || at === 'first') sides[0].push(line)
      if (at === 'both' || at === 'second') sides[1].push(line)
    }
  }
  return found && at === 'both' ? [sides[0].join('\n'), sides[1].join('\n')] : null
}

/**
 * Both versions on one board: the first as it is, and the frames and sections only the second
 * has. Two people each adding a frame often put it in the same place, so one that would land on
 * another goes beside the rest.
 */
function mergeSides(first: string, second: string): string {
  const [ours, theirs] = [parseManifest(first, ''), parseManifest(second, '')]
  const known = new Set(ours.frames.map((frame) => frame.id))
  const frames: BoardFrameLayout[] = [...ours.frames]
  for (const frame of theirs.frames) {
    if (known.has(frame.id)) continue
    const covered = frames.some((other) => overlaps(frame, other, 0))
    frames.push(covered ? { ...frame, ...placeFrame(frames, frame) } : frame)
  }
  const named = new Set(ours.sections.map((section) => section.id))
  const sections = [
    ...ours.sections,
    ...theirs.sections.filter((section) => !named.has(section.id)),
  ]
  return JSON.stringify({ ...ours, name: ours.name || theirs.name, frames, sections })
}

/**
 * The manifest in a `canvas.json`'s text: the text itself when it's fine, and put together from
 * both versions when git left a conflict in it. Null when there's no manifest of Gui's in it.
 */
export function manifestText(text: string | null): string | null {
  if (text === null) return null
  // Some Windows editors start a file with a byte order mark, which JSON doesn't allow.
  const plain = text.replace(/^\uFEFF/, '')
  if (isCanvasManifest(plain)) return plain
  const sides = conflictSides(plain)?.filter(isCanvasManifest)
  if (!sides?.length) return null
  return sides.length === 2 ? mergeSides(sides[0], sides[1]) : sides[0]
}
