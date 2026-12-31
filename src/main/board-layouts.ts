import { rm } from 'node:fs/promises'
import {
  type BoardManifest,
  byId,
  cleanSections,
  frameLimit,
  parseManifest,
  sectionId,
} from '../shared/board'
import { readKept, writeFileAtomic } from './atomic-file'

/** How many frames a canvas held in Gui before it could hold more, and all such a Gui saves. */
export const HELD_BEFORE = 60
/** The size such a Gui gives a page it finds without a place, named as its file. */
const FOUND = { width: 1440, height: 900 }
/** `canvas.json` has a change at once; this follows once the canvas has rested a little. */
const WRITE_AFTER_MS = 2000

type Layout = Pick<BoardManifest, 'frames' | 'sections'>

/**
 * `sections` with the frames `back` in them again as `from` had them. One that's gone comes back
 * only when none of its frames is `on` the board, so nobody saw it to take it apart.
 */
function sectionsWith(
  sections: Layout['sections'],
  from: Layout['sections'],
  back: ReadonlySet<string>,
  on: { has(id: string): boolean },
) {
  const next = [...sections]
  for (const section of from) {
    const members = section.frames.filter((id) => back.has(id))
    if (!members.length) continue
    const had = new Set(section.frames)
    const at = next.findIndex(
      ({ id, frames }) => id === section.id && frames.some((f) => had.has(f)),
    )
    if (at >= 0) next[at] = { ...next[at], frames: [...next[at].frames, ...members] }
    else if (!section.frames.some((id) => on.has(id) && !back.has(id))) {
      // One made meanwhile may have its id ("Section 3"): they're two.
      const taken = new Set(next.map(({ id }) => id))
      const id = taken.has(section.id) ? sectionId(section.name, taken) : section.id
      next.push({ ...section, id, frames: members })
    }
  }
  return next
}

/**
 * Where everything stands on a canvas of more frames than an older Gui holds. One of those (on
 * another Mac, or a teammate's) leaves the pages past its 60 alone, but the `canvas.json` it saves
 * no longer says where they were, what they're called or which section they were in. Gui keeps
 * that in its own data until it deletes the page itself (`forget`): one that's only missing may be
 * on another branch, or on its way. Pages found without a place get theirs back (`restore`).
 */
export class LayoutMemory {
  private layout: Layout = { frames: [], sections: [] }
  /** The file's text; '' without one */
  private written = ''
  private timer: ReturnType<typeof setTimeout> | null = null

  /** `file` is in Gui's data; null keeps nothing. */
  constructor(private readonly file: string | null) {}

  /** The canvas has, or has had, more frames than an older Gui holds. */
  get large() {
    return this.layout.frames.length > HELD_BEFORE
  }

  async open() {
    // One that can't be read is only places lost: those pages go where new ones do.
    this.written = (this.file && (await readKept(this.file).catch(() => null))) || ''
    if (this.written) this.layout = parseManifest(this.written, '')
  }

  /**
   * The canvas as it's saved, once it has had more frames `on` the board than an older Gui holds;
   * what it lacks of what's remembered stays remembered.
   */
  keep({ frames, sections }: BoardManifest, on: number) {
    const known = this.layout
    if (!this.file || (on <= HELD_BEFORE && !known.frames.length)) return
    if (frames === known.frames && sections === known.sections) return
    const has = byId(frames)
    const missing = known.frames.filter((frame) => !has.has(frame.id))
    const back = new Set(missing.map((frame) => frame.id))
    this.layout = missing.length
      ? {
          frames: [...frames, ...missing].slice(0, frameLimit()),
          sections: sectionsWith(sections, known.sections, back, has),
        }
      : { frames, sections }
    this.writeSoon()
  }

  /**
   * Gui is about to delete these frames, and a page made later under such a name is another: that
   * is written first, whatever happens to Gui next.
   */
  async forget(ids: Iterable<string>) {
    const gone = new Set(ids)
    const frames = this.layout.frames.filter((frame) => !gone.has(frame.id))
    if (frames.length === this.layout.frames.length) return
    this.layout = { frames, sections: cleanSections(this.layout.sections, frames) }
    await this.flush()
  }

  /**
   * `canvas` as someone saved it, without the frames an older Gui had no place for: when some of
   * its 60 are deleted, it takes in as many of the pages it left out, as new ones. Off the board,
   * they're pages without a place here too, and get back the one that's remembered.
   */
  withoutFound(canvas: BoardManifest): BoardManifest {
    if (canvas.large || canvas.frames.length > HELD_BEFORE) return canvas
    const leftOut = byId(this.layout.frames.slice(HELD_BEFORE))
    const frames = canvas.frames.filter(
      ({ id, name, width, height }) =>
        !leftOut.has(id) || name !== id || width !== FOUND.width || height !== FOUND.height,
    )
    if (frames.length === canvas.frames.length) return canvas
    return { ...canvas, frames, sections: cleanSections(canvas.sections, frames) }
  }

  /**
   * The frames among `ids`, pages without a place, that had one, `room` of them at most, and the
   * sections of `canvas` with them in.
   */
  restore(ids: readonly string[], canvas: Layout, room: number): Layout {
    const wanted = new Set(ids)
    const frames = this.layout.frames.filter((frame) => wanted.has(frame.id)).slice(0, room)
    if (!frames.length) return { frames, sections: canvas.sections }
    const back = new Set(frames.map((frame) => frame.id))
    const on = new Set(canvas.frames.map((frame) => frame.id))
    return { frames, sections: sectionsWith(canvas.sections, this.layout.sections, back, on) }
  }

  private writeSoon() {
    this.timer ??= setTimeout(() => void this.flush(), WRITE_AFTER_MS)
  }

  async flush() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    // Small enough for any Gui, `canvas.json` is all it takes.
    const text = this.large ? JSON.stringify(this.layout) : ''
    if (!this.file || text === this.written) return
    try {
      if (text) await writeFileAtomic(this.file, text)
      else await rm(this.file, { force: true })
      this.written = text
    } catch (error) {
      console.error('[gui] failed to remember where a canvas’s frames were', error)
    }
  }
}
