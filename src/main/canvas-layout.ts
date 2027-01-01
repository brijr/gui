import {
  type BoardFrameLayout,
  type BoardManifest,
  type BoardSection,
  byId,
  cleanSections,
  sectionsByFrame,
} from '../shared/board'

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** `after` where it changed from `before` and is still as `before` had it; otherwise `now`. */
function pick<T>(now: T, before: T, after: T): T {
  return !same(before, after) && same(now, before) ? after : now
}

function mergeFrame(
  now: BoardFrameLayout,
  before: BoardFrameLayout,
  after: BoardFrameLayout,
): BoardFrameLayout {
  const place = pick(
    { x: now.x, y: now.y },
    { x: before.x, y: before.y },
    { x: after.x, y: after.y },
  )
  const size = pick(
    { width: now.width, height: now.height },
    { width: before.width, height: before.height },
    { width: after.width, height: after.height },
  )
  return { ...now, ...place, ...size, name: pick(now.name, before.name, after.name) }
}

const mergeSection = (now: BoardSection, before: BoardSection, after: BoardSection) => ({
  ...now,
  name: pick(now.name, before.name, after.name),
  // In this order: which they are is up to each of them.
  frames: pick(now.frames, before.frames, after.frames),
})

/**
 * Items as they are now, with what changed from `before` to `after` applied: one both have is
 * merged, one only `before` has goes, one only `after` has comes back as `after` had it (in
 * place of however it's on the board now), and one neither has (made since) stays. Then those
 * `after` has that aren't here at all.
 */
function mergeItems<T extends { id: string }>(
  now: readonly T[],
  before: readonly T[],
  after: readonly T[],
  merge: (now: T, before: T, after: T) => T,
): T[] {
  const was = new Map(before.map((item) => [item.id, item]))
  const will = new Map(after.map((item) => [item.id, item]))
  const here = new Set(now.map((item) => item.id))
  const merged: T[] = []
  for (const item of now) {
    const from = was.get(item.id)
    const to = will.get(item.id)
    if (from && to) merged.push(merge(item, from, to))
    else if (to) merged.push(to)
    else if (!from) merged.push(item)
  }
  for (const item of after) if (!here.has(item.id) && !was.has(item.id)) merged.push(item)
  return merged
}

/**
 * A canvas's layout as undoing, redoing or restoring a version leaves it: what changed in the
 * layout from checkpoint `before` to `after`, applied onto the board as it is now (`now`).
 *
 * The rule: each frame's place, size, name and section, each section's name, and the
 * canvas's name go to how `after` has them where they changed between the two and are still
 * as `before` left them. One changed since (the user's own later move of that frame, say)
 * stays as it is now; so do frames and sections made since, and the camera. Frames that only
 * `after` has come back where `after` had them (their pages are back by now, and the board
 * placed them anew); frames only `before` has go, with their pages.
 *
 * Undoing a turn is `before`: the turn's last checkpoint, `after`: the one before it began.
 */
export function mergeLayout(
  now: BoardManifest,
  before: BoardManifest,
  after: BoardManifest,
): BoardManifest {
  const frames = mergeItems(now.frames, before.frames, after.frames, mergeFrame)
  const [had, has] = [byId(before.frames), byId(after.frames)]
  // The board may have put one that comes back in a section already.
  const left = now.sections.map((section) => ({
    ...section,
    frames: section.frames.filter((id) => had.has(id) || !has.has(id)),
  }))
  const sections = mergeItems(left, before.sections, after.sections, mergeSection)
  const [there, known] = [byId(sections), new Set([...left, ...before.sections].map((s) => s.id))]
  const [is, was, will] = [left, before.sections, after.sections].map(sectionsByFrame)
  const home = (id: string) => {
    const to = will.get(id)?.id
    // A section that comes back takes those that are in none by now.
    if (to !== undefined && !is.has(id) && !known.has(to)) return to
    const section = pick(is.get(id)?.id, was.get(id)?.id, to)
    // One whose section is gone by this is where it was before that.
    return section === undefined || there.has(section) ? section : to
  }
  const to = new Map([...is.keys(), ...will.keys()].map((id) => [id, home(id)]))
  const filled = sections.map((section) => {
    const members = [...new Set([...section.frames, ...to.keys()])]
    return { ...section, frames: members.filter((id) => to.get(id) === section.id) }
  })
  return {
    ...now,
    name: pick(now.name, before.name, after.name),
    frames,
    sections: cleanSections(filled, frames),
  }
}

/** The frames and sections of a canvas */
export type Layout = Pick<BoardManifest, 'frames' | 'sections'>

/** `before` and `after`, less what only one of them has and someone else has changed since. */
function untouched<T extends { id: string }>(
  now: readonly T[],
  before: readonly T[],
  after: readonly T[],
  moved = (_id: string) => false,
) {
  const [is, was, made] = [byId(now), byId(before), byId(after)]
  const own = ({ id }: T) =>
    (was.has(id) && made.has(id)) || (same(is.get(id), made.get(id)) && !moved(id))
  return { before: before.filter(own), after: after.filter(own) }
}

/**
 * A change of the user's to the board, from `before` to `after`, taken back from the board as it is
 * now. What someone else has changed since stays as they have it: also a frame or section made then
 * that they changed or put in another section, and one deleted then that they put back. `again`:
 * nobody has but by messages undone or redone since (`barUndo`), so it's the user's that counts.
 */
export function takeBack(now: BoardManifest, before: Layout, after: Layout, again = false) {
  const as = ({ frames, sections }: Layout): BoardManifest => ({ ...now, frames, sections })
  // Nobody has, so it's the board from before to the last detail, such as the order of its frames.
  if (sameLayout(now, as(after))) return as(before)
  if (again) return mergeLayout(as(before), as(after), now)
  const [is, was] = [now, after].map(({ sections }) => sectionsByFrame(sections))
  const moved = (id: string) => is.get(id)?.id !== was.get(id)?.id
  const frames = untouched(now.frames, before.frames, after.frames, moved)
  const sections = untouched(now.sections, before.sections, after.sections)
  return mergeLayout(
    now,
    as({ frames: frames.after, sections: sections.after }),
    as({ frames: frames.before, sections: sections.before }),
  )
}

/** The same frames and sections, named alike: the camera aside, nothing a user would see moved. */
export function sameLayout(a: BoardManifest | null, b: BoardManifest | null) {
  const layout = (m: BoardManifest | null) =>
    m && { name: m.name, frames: m.frames, sections: m.sections }
  return same(layout(a), layout(b))
}

/**
 * A new frame's name: `base` ("Desktop"), or numbered past every "Desktop N" on the board, so
 * it's never one in use, even after one in the middle was deleted.
 */
export function nextFrameName(base: string, frames: readonly { name: string }[]) {
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^${escaped}(?: (\\d+))?$`)
  let highest = 0
  for (const frame of frames) {
    const match = pattern.exec(frame.name)
    if (match) highest = Math.max(highest, match[1] ? Number(match[1]) : 1)
  }
  return highest ? `${base} ${highest + 1}` : base
}
