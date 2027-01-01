import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { constants, type FSWatcher, watch } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { NativeImage } from 'electron'
import {
  BOARD_MANIFEST,
  BOARD_ZOOM_MIN,
  type BoardCamera,
  type BoardFrameLayout,
  type BoardManifest,
  type BoardSection,
  byId,
  clampEdge,
  clampZoom,
  cleanName,
  cleanSections,
  FRAMES_DIR,
  frameId,
  frameLimit,
  isFrameId,
  parseCamera,
  placeFrame,
  placeInSection,
  ROW_FRAMES,
  regroupSections,
  type SharpRequest,
  sectionBounds,
  sectionId,
  sectionsByFrame,
  starterHtml,
} from '../shared/board'
import {
  assetRefs,
  type CopiedFrame,
  type CopiedFrames,
  pastePlaces,
} from '../shared/board-clipboard'
import { MAX_UNDO_BYTES } from '../shared/bounded'
import { boardRectFromBoardView, boardViewRect } from '../shared/coords'
import type { BoardFrame, BoardState } from '../shared/types'
import { writeFileAtomic } from './atomic-file'
import { thumbsDir, thumbsUrl, writeManifest } from './board'
import { isBoardAsset } from './board-assets'
import { BoardCaptures } from './board-capture'
import { OffscreenBoardRenderer } from './board-capture-renderer'
import { HELD_BEFORE, LayoutMemory } from './board-layouts'
import { putPages, sweepPageTemps } from './board-pages'
import {
  aFewAtOnce,
  BoardMutations,
  leadsOutside,
  ManifestFile,
  openManifest,
  PAGES_AT_ONCE,
  requireOwnFolder,
} from './board-persistence'
import { type Layout, mergeLayout, sameLayout, takeBack } from './canvas-layout'

/** Changes to a frame's file come in bursts as it's written; look once they've settled. */
const SETTLE_MS = 250
/** A save that fails is tried again after this long, then after twice as long, up to the last */
const SAVE_AGAIN_MS = 500
const SAVE_AGAIN_LAST_MS = 32_000
/** Of many frames made at once, a crash leaves at most this many pages without name and place. */
const SAVE_EVERY = 25
/** How many of the user's own board changes ⌘Z can undo. */
const MAX_UNDO = 50

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
}

const sameFrame = (a: BoardFrame, b: BoardFrame) =>
  (Object.keys(b) as (keyof BoardFrame)[]).every((key) => a[key] === b[key])

/** A page's text as `written` keeps it: small, however many pages there are and however long. */
const textOf = (html: string) => createHash('sha256').update(html).digest('base64url')

/** One DNS label, as a canvas's id is (Gui's are 12 hex characters). */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * The hostname a canvas's pages are served on: `<canvas>.localhost`, which Chromium resolves to
 * loopback itself. Its own site, so frames share no cookies with the user's apps on `localhost`
 * or `127.0.0.1` in the preview's session (cookies ignore ports), nor with other canvases.
 */
export function canvasHost(id: string) {
  const label = DNS_LABEL.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 16)
  return `${label}.localhost`
}

/**
 * What's on the board of `whole`: not the frames whose page is `missing`, nor a section of only
 * those.
 */
const onBoard = ({ frames, sections }: Layout, missing: ReadonlySet<string>): Layout => {
  if (!missing.size) return { frames, sections }
  const on = frames.filter((frame) => !missing.has(frame.id))
  return { frames: on, sections: cleanSections(sections, on) }
}

/** A board change the user made, and how to take it back (`takeBack`). */
interface UndoEntry {
  /** When it was made or redone; when it was undone, of one to redo */
  at: number
  before: Layout
  after: Layout
  /** Pages it put there, hashed (`textOf`): taking it back deletes one only while it's still that */
  made: Map<string, string | undefined>
  /** Pages of frames the change removed, to write back */
  files: Record<string, string>
  /** What `files` holds, in bytes, for MAX_UNDO_BYTES */
  bytes: number
}

/** Past MAX_UNDO steps or MAX_UNDO_BYTES of deleted pages, the oldest go, never the newest. */
function trimHistory(stack: UndoEntry[]) {
  if (stack.length > MAX_UNDO) stack.shift()
  let total = stack.reduce((sum, entry) => sum + entry.bytes, 0)
  while (stack.length > 1 && total > MAX_UNDO_BYTES) total -= stack.shift()?.bytes ?? 0
}

/** A page in frames/ left off the board: misnamed, or past what a canvas holds */
export interface IgnoredPage {
  file: string
  reason: 'name' | 'full'
}

export interface NewFrame {
  name: string
  width: number
  height: number
  /** Its page; a starter page when not given */
  html?: string
  /** Where on the board; placed beside `after` (or everything) when not given */
  at?: { x: number; y: number }
  /** Frames to place it beside, such as the one it's a variation of */
  after?: string[]
}

export interface BoardSessionEvents {
  /** Anything the board shows changed */
  change: []
  /** A frame's page was rewritten, so a preview showing it should load it again */
  frameChanged: [id: string]
}

/**
 * An open canvas (main/board.ts): its frames and their layout, kept in step with the frame
 * files whoever writes them (the user's board, the agent's canvas tools, the agent editing
 * files directly, an undone turn); a loopback server for its pages and thumbnails; and its
 * thumbnails, captured offscreen as pages change.
 *
 * Pages come and go in any order and at any speed: git switching branches, a sync, `rm`, an undone
 * turn. So a frame whose page is missing isn't on the board, but keeps its name, place and section
 * in `canvas.json`, and is there again when its page is. Only Gui deleting it takes it out.
 */
export class BoardSession extends EventEmitter<BoardSessionEvents> {
  readonly root: string
  readonly id: string
  /** The canvas as `canvas.json` has it, frames without their page too (`board` leaves them out) */
  private manifest: BoardManifest = {
    version: 1,
    name: 'Untitled canvas',
    createdAt: 0,
    frames: [],
    sections: [],
    camera: null,
  }
  /** The frames whose page isn't there, as far as the folder was last looked at */
  private missing: ReadonlySet<string> = new Set()
  /**
   * Frames for pages found without one, as Gui placed them and not saved yet. Their pages would be
   * found again, so they're no reason to save, and go when their page does: a sync may still be
   * deleting it, or about to bring a `canvas.json` that has it.
   */
  private found = new WeakSet<BoardFrameLayout>()
  /** `board`, and what it was made of */
  private shown: { of: Layout; missing: ReadonlySet<string>; board: Layout } | null = null
  private readonly mutations = new BoardMutations()
  private readonly file: ManifestFile
  private readonly captures: BoardCaptures
  /** The frames as `state` last had them */
  private drawn: BoardFrame[] = []
  private selection: string[] = []
  private openFrame: string | null = null
  private undoStack: UndoEntry[] = []
  /** The user's change that's being made, or was last; null when it's someone else's */
  private edit: UndoEntry | null = null
  /**
   * The user's last change before someone else changed the canvas: ⌘Z doesn't go past that on its
   * own, but does once the message that did it is undone (`relayout`).
   */
  private barred: UndoEntry | null = null
  /** What ⌘Z took back, newest last, for ⇧⌘Z; any new change, the user's or not, ends it */
  private redoStack: UndoEntry[] = []
  /**
   * Each page as this session last wrote it, hashed (`textOf`), to tell its own writes from
   * someone else's (the agent editing the file) when the watcher reports them.
   */
  private written = new Map<string, string>()
  private server: Server | null = null
  private token = randomBytes(16).toString('hex')
  private port = 0
  private watchers: FSWatcher[] = []
  private timers = new Map<string, NodeJS.Timeout>()
  private saveTimer: NodeJS.Timeout | null = null
  /** How long after a save fails it's tried again; the next change starts over */
  private saveAgain = SAVE_AGAIN_MS
  /** The manifest was read: until then there's nothing of the canvas's own to save. */
  private loaded = false
  private disposed = false
  private completion: Promise<void> | null = null
  /**
   * Where the board was looking, for a canvas in a folder of the user's: kept in Gui's data
   * (`view`) rather than its manifest, which they may share through git. Null for one in Gui's
   * own data, whose manifest keeps it.
   */
  private readonly viewFile: string | null
  private view: BoardCamera | null = null
  private viewTimer: NodeJS.Timeout | null = null
  private readonly layouts: LayoutMemory

  constructor(
    root: string,
    id: string,
    {
      view,
      layouts = null,
      size = () => null,
    }: {
      view?: string
      /** Where Gui remembers a big canvas's layout in its own data (`LayoutMemory`) */
      layouts?: string | null
      /** The board's size in the window, in CSS pixels */
      size?: () => { width: number; height: number } | null
    } = {},
  ) {
    super()
    this.root = resolve(root)
    this.id = id
    this.viewFile = view ?? null
    this.layouts = new LayoutMemory(layouts)
    this.file = new ManifestFile(this.root, (...given) => writeManifest(this.root, ...given))
    this.captures = new BoardCaptures(
      {
        root: this.root,
        thumbs: thumbsDir(this.id),
        frames: () => this.frames,
        frame: (id) => this.frame(id),
        url: (id) => this.frameUrl(id),
        view: () => {
          const [camera, shown] = [this.camera, size()]
          return camera && shown?.width && shown.height
            ? boardRectFromBoardView(boardViewRect(0, 0, shown.width, shown.height), camera)
            : null
        },
        changed: () => this.emit('change'),
      },
      new OffscreenBoardRenderer(),
    )
  }

  open() {
    return this.mutations.run(async () => {
      // One of the user's folders that lost its manifest's name is still called something.
      this.manifest = await openManifest(this.root, this.viewFile ? basename(this.root) : undefined)
      this.file.observe(this.manifest)
      this.loaded = true
      if (this.viewFile) {
        const saved = await readFile(this.viewFile, 'utf8').catch(() => null)
        let camera: unknown = null
        try {
          camera = saved ? JSON.parse(saved) : null
        } catch {}
        // A manifest that came with a view (written by hand) starts there.
        this.view = parseCamera(camera) ?? this.manifest.camera
      }
      await Promise.all([this.layouts.open(), sweepPageTemps(this.root, FRAMES_DIR)])
      if (this.disposed) return
      this.manifest = this.layouts.withoutFound(this.manifest)
      await this.syncFrames()
      for (const id of this.missing) void this.captures.forget(id)
      // One put right as it opened is saved now too, so what the user commits next is good. A
      // folder Gui can't write in still opens to look at.
      await this.file.read().catch(() => undefined)
      await this.write(true).catch((error: unknown) =>
        console.error('[gui] could not save the canvas as it opened', error),
      )
      if (this.disposed) return
      await this.serve()
      if (this.disposed) return
      this.watch()
      await this.captures.open()
    })
  }

  get name() {
    return this.manifest.name
  }

  /** Where the board is looking, as last said; null until it is */
  private get camera() {
    return this.viewFile ? this.view : this.manifest.camera
  }

  /** What's on the board: every frame with a page, and the sections with one of those. */
  private get board(): Layout {
    const { manifest, missing, shown } = this
    if (
      shown?.missing === missing &&
      shown.of.frames === manifest.frames &&
      shown.of.sections === manifest.sections
    )
      return shown.board
    const board = onBoard(manifest, missing)
    this.shown = { of: manifest, missing, board }
    return board
  }

  get frames(): readonly BoardFrameLayout[] {
    return this.board.frames
  }

  get sections(): readonly BoardSection[] {
    return this.board.sections
  }

  /** When the user last changed the board; 0 when there's nothing of that to take back */
  get changedAt() {
    return this.undoStack.at(-1)?.at ?? 0
  }

  /** When the user last undid a change of the board, of what ⇧⌘Z can put back */
  get undoneAt() {
    return this.redoStack.at(-1)?.at ?? 0
  }

  private get undoable() {
    const last = this.undoStack.at(-1)
    return last === this.barred ? undefined : last
  }

  section(id: string) {
    return this.sections.find((section) => section.id === id) ?? null
  }

  /** Where its pages are served: the only place frame addresses are made (`canvasHost`). */
  get origin() {
    return `http://${canvasHost(this.id)}:${this.port}`
  }

  /** The page's address in the preview */
  frameUrl(id: string) {
    return `${this.origin}/${this.token}/${FRAMES_DIR}/${id}.html`
  }

  /** The frame a preview address shows, when it's one of this canvas's pages */
  frameAt(url: string | null): string | null {
    if (!url) return null
    const prefix = `${this.origin}/${this.token}/${FRAMES_DIR}/`
    if (!url.startsWith(prefix)) return null
    const id = url.slice(prefix.length).replace(/\.html([?#].*)?$/, '')
    return this.has(id) ? id : null
  }

  framePath(id: string) {
    return join(this.root, FRAMES_DIR, `${id}.html`)
  }

  /** A frame's page to read for the user; refused when a link there leads out of the canvas. */
  async ownPage(id: string) {
    if (await leadsOutside(this.root, FRAMES_DIR, `${id}.html`))
      throw new Error(
        'The frame’s page is behind a link that leads out of the canvas, so Gui doesn’t read it.',
      )
    return this.framePath(id)
  }

  /** A frame's page as text; null when there's none of the canvas's own. */
  private page(id: string) {
    return this.ownPage(id)
      .then((path) => readFile(path, 'utf8'))
      .catch(() => null)
  }

  has(id: string) {
    return byId(this.board.frames).has(id)
  }

  frame(id: string) {
    return byId(this.board.frames).get(id) ?? null
  }

  get selected(): readonly string[] {
    return this.selection
  }

  get openId(): string | null {
    return this.openFrame
  }

  /**
   * The frames as the board draws them. One that's as it was is the same object as last time,
   * and so is the list when they all are: what's sent of them is what isn't (`boardNews`).
   */
  private drawnFrames(): BoardFrame[] {
    const last = byId(this.drawn)
    const frames = this.board.frames.map((layout): BoardFrame => {
      const frame = { ...layout, ...this.captures.status(layout.id) }
      const before = last.get(layout.id)
      return before && sameFrame(before, frame) ? before : frame
    })
    if (frames.length !== this.drawn.length || frames.some((frame, i) => frame !== this.drawn[i]))
      this.drawn = frames
    return this.drawn
  }

  state(): BoardState {
    return {
      id: this.id,
      name: this.manifest.name,
      frames: this.drawnFrames(),
      sections: this.board.sections,
      selection: this.selection,
      open: this.openFrame,
      camera: this.camera,
      thumbs: thumbsUrl(this.id),
      canUndo: !!this.undoable,
      canRedo: this.redoStack.length > 0,
    }
  }

  // The user's board

  select(ids: string[]) {
    if (this.disposed) return
    const next = [...new Set(ids.filter((id) => this.has(id)))]
    if (next.join() === this.selection.join()) return
    this.selection = next
    this.emit('change')
  }

  setOpen(id: string | null) {
    if (this.disposed) return
    const next = id && this.has(id) ? id : null
    if (next === this.openFrame) return
    this.openFrame = next
    if (next && !this.selection.includes(next)) this.selection = [next]
    this.emit('change')
  }

  setCamera({ x, y, zoom }: BoardCamera) {
    if (this.disposed) return
    const camera = { x: Math.round(x), y: Math.round(y), zoom: clampZoom(zoom, BOARD_ZOOM_MIN) }
    if (this.viewFile) {
      this.view = camera
      if (this.viewTimer) clearTimeout(this.viewTimer)
      this.viewTimer = setTimeout(() => void this.saveView(), 500)
      return
    }
    this.manifest = { ...this.manifest, camera }
    // Panning saves often; one write once it rests. Not a change anything else shows.
    this.scheduleSave()
  }

  /**
   * Moves and resizes frames; one undo step for all of them. The user's (`regroup`) drags
   * frames into and out of sections as they land; the agent's leave sections as they are.
   */
  arrange(
    updates: { id: string; x?: number; y?: number; width?: number; height?: number }[],
    regroup = false,
    user = true,
  ) {
    return this.mutations.run(async () => this.arrangeFrames(updates, regroup, user))
  }

  private arrangeFrames(
    updates: { id: string; x?: number; y?: number; width?: number; height?: number }[],
    regroup: boolean,
    user: boolean,
  ) {
    const byId = new Map(updates.map((update) => [update.id, update]))
    if (![...byId.keys()].some((id) => this.has(id))) return
    this.beginEdit(user)
    const before = this.board
    const frames = this.manifest.frames.map((frame) => {
      const update = byId.get(frame.id)
      if (!update || !this.has(frame.id)) return frame
      return {
        ...frame,
        x: update.x === undefined ? frame.x : Math.round(update.x),
        y: update.y === undefined ? frame.y : Math.round(update.y),
        width: update.width === undefined ? frame.width : clampEdge(update.width),
        height: update.height === undefined ? frame.height : clampEdge(update.height),
      }
    })
    const moved = frames
      .filter((frame, i) => {
        const before = this.manifest.frames[i]
        return frame.x !== before.x || frame.y !== before.y
      })
      .map((frame) => frame.id)
    let { sections } = this.manifest
    if (regroup && moved.length) {
      const after = onBoard({ frames, sections }, this.missing).frames
      const next = regroupSections(before.sections, after, moved, before.frames)
      sections = this.withMissing(next)
    }
    this.setFrames(frames, sections)
    for (const update of updates) {
      if (update.width !== undefined || update.height !== undefined) this.queueCapture(update.id)
    }
  }

  /** The canvas's sections with the board's as `next`; frames without a page stay in theirs. */
  private withMissing(next: BoardSection[]) {
    if (!this.missing.size) return next
    const after = byId(next)
    return this.manifest.sections.map((section) => {
      const away = section.frames.filter((id) => this.missing.has(id))
      return { ...section, frames: [...(after.get(section.id)?.frames ?? []), ...away] }
    })
  }

  rename(id: string, input: string, user = true) {
    return this.mutations.run(async () => {
      const name = cleanName(input)
      const frame = this.frame(id)
      if (!name || !frame || frame.name === name) return
      this.beginEdit(user)
      this.setFrames(this.manifest.frames.map((f) => (f.id === id ? { ...f, name } : f)))
    })
  }

  renameBoard(input: string) {
    return this.mutations.run(async () => {
      const name = cleanName(input)
      if (!name || name === this.manifest.name) return
      this.manifest = { ...this.manifest, name }
      await this.write()
      this.emit('change')
    })
  }

  /** A new frame with its page written; the user's (undoable) or the agent's. */
  create(spec: NewFrame, user = true): Promise<BoardFrameLayout> {
    return this.mutations.run(() => this.createFrame(spec, user, !user))
  }

  private async createFrame(
    spec: NewFrame,
    user: boolean,
    agent = false,
  ): Promise<BoardFrameLayout> {
    if (this.frames.length >= frameLimit())
      throw new Error(`A canvas holds up to ${frameLimit()} frames. Delete some first.`)
    const { frame, home } = await this.writeFrame(spec, await this.takenNames())
    if (user || agent) this.beginEdit(user)
    // File reconciliation shares this mutation lane: the watcher sees this placement first.
    this.addToBoard(frame, home)
    this.emit('change')
    // It's there: one that can't be saved now is saved later (`write`).
    await this.write().catch((error: unknown) =>
      console.error('[gui] could not save the new frame yet', error),
    )
    this.queueCapture(frame.id)
    return frame
  }

  /**
   * Names a new page can't have: a file left behind (deleted from the board, not the disk) keeps
   * its, and so does a frame whose page is missing.
   */
  private async takenNames() {
    await requireOwnFolder(this.root, FRAMES_DIR)
    const taken = new Set(this.manifest.frames.map((frame) => frame.id))
    for (const file of await readdir(join(this.root, FRAMES_DIR)).catch(() => [] as string[]))
      taken.add(file.replace(/\.html$/, ''))
    return taken
  }

  /** Writes a new frame's page, and says where on the board it goes: `home` is the section it joins. */
  private async writeFrame(spec: NewFrame, taken: Set<string>) {
    const name = cleanName(spec.name) ?? 'Frame'
    let id = frameId(name, taken)
    await mkdir(join(this.root, FRAMES_DIR), { recursive: true })
    while (true) {
      taken.add(id)
      try {
        // An external file can appear after readdir. Never replace a page we did not create.
        const html = spec.html ?? starterHtml(name)
        await writeFile(this.framePath(id), html, { flag: 'wx' })
        this.written.set(id, textOf(html))
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        id = frameId(name, taken)
      }
    }
    const size = { width: clampEdge(spec.width), height: clampEdge(spec.height) }
    const after = (spec.after ?? []).flatMap((id) => this.frame(id) ?? [])
    // Beside a frame in a section, it joins that section; otherwise it keeps out of them all.
    const { sections, frames } = this.board
    const homes = sectionsByFrame(sections)
    let home = after.map((frame) => homes.get(frame.id)).find(Boolean) ?? null
    const areas = (except: string | null) =>
      sections.flatMap((section) =>
        section.id === except ? [] : (sectionBounds(section, frames) ?? []),
      )
    let at = spec.at ?? null
    if (!at && home) {
      const members = home.frames.flatMap((id) => this.frame(id) ?? [])
      at = placeInSection(frames, areas(home.id), members, size, after)
      // Nowhere in its section without growing it onto another: it goes beside them all.
      if (!at) home = null
    }
    at ??= placeFrame([...frames, ...areas(home?.id ?? null)], size, after)
    const frame: BoardFrameLayout = { id, name, x: Math.round(at.x), y: Math.round(at.y), ...size }
    return { frame, home: home?.id ?? null }
  }

  /** A frame whose page is written, on the board and in the section `home`; said and saved after. */
  private addToBoard(frame: BoardFrameLayout, home: string | null) {
    const on = ({ frames, sections }: Layout): Layout => ({
      frames: [...frames, frame],
      sections: home
        ? sections.map((section) =>
            section.id === home ? { ...section, frames: [...section.frames, frame.id] } : section,
          )
        : sections,
    })
    this.manifest = { ...this.manifest, ...on(this.manifest) }
    // Not the board as it is by now: of many, what others do meanwhile comes in with a save.
    if (!this.edit) return
    this.edit.after = on(this.edit.after)
    this.edit.made.set(frame.id, this.written.get(frame.id))
  }

  /** Copies of frames beside the originals, selected in their place. */
  duplicate(ids: string[], user = true): Promise<BoardFrameLayout[]> {
    return this.mutations.run(async () => {
      const sources = [...new Set(ids)].flatMap((id) => this.frame(id) ?? [])
      const pages = await this.pagesToCopy(sources)
      return this.addFrames(
        sources.map((source, i) => (made) => ({
          name: `${source.name} copy`,
          width: source.width,
          height: source.height,
          html: pages[i],
          after: [source.id, ...made.map((frame) => frame.id)],
        })),
        user,
      )
    })
  }

  /** Frames as ⌘C puts them on the clipboard: where they are, their size, name and page. */
  copyable(ids: string[]): Promise<CopiedFrame[]> {
    return this.mutations.run(async () => {
      const frames = [...new Set(ids)].flatMap((id) => this.frame(id) ?? [])
      const pages = await this.pagesToCopy(frames)
      return frames.map((frame, i) => ({ ...frame, html: pages[i] }))
    })
  }

  /**
   * The pages of `frames`, all of them or none: a cut deletes what it copied. Read a few at a
   * time, as hundreds at once can be more files than a process may have open.
   */
  private async pagesToCopy(frames: readonly BoardFrameLayout[]) {
    const read = async ({ id, name }: BoardFrameLayout) => {
      const html = await this.page(id)
      if (html === null)
        throw new Error(`Gui can’t read the page of “${name}”, so nothing was copied.`)
      return html
    }
    const pages: string[] = []
    while (pages.length < frames.length) {
      const next = frames.slice(pages.length, pages.length + PAGES_AT_ONCE)
      pages.push(...(await Promise.all(next.map(read))))
    }
    return pages
  }

  /**
   * Frames from the clipboard, as new frames laid out as they were copied: beside their
   * originals when they're on this canvas, or else what's selected, or else everything. The
   * shared files their pages use come along from `assets` (the canvas they were copied from)
   * when this canvas has none of that name. One undo step; selected in place of what was.
   */
  paste(copied: CopiedFrames, assets: string | null, user = true): Promise<BoardFrameLayout[]> {
    return this.mutations.run(async () => {
      const here = copied.canvas === this.id
      const room = copied.frames.length <= frameLimit() - this.frames.length
      // Only when they'll fit: a paste that can't happen leaves nothing behind.
      if (assets && !here && room) await this.bringAssets(copied.frames, assets)
      const originals = here ? copied.frames.flatMap((frame) => this.frame(frame.id) ?? []) : []
      const after = originals.length
        ? originals
        : this.selection.flatMap((id) => this.frame(id) ?? [])
      const { frames, sections } = this.board
      const taken = [...frames, ...sections.flatMap((s) => sectionBounds(s, frames) ?? [])]
      const places = pastePlaces(copied.frames, taken, after)
      return this.addFrames(
        copied.frames.map((frame, i) => () => ({
          name: frame.name,
          width: frame.width,
          height: frame.height,
          html: frame.html,
          at: places[i],
        })),
        user,
      )
    })
  }

  /** The files under `from` (another canvas's assets/) that pages use, where this canvas has none. */
  private async bringAssets(frames: readonly CopiedFrame[], from: string) {
    if (await leadsOutside(dirname(from), basename(from))) return
    const source = await realpath(from).catch(() => null)
    const rootReal = await realpath(this.root).catch(() => null)
    if (!source || !rootReal) return
    const assetsDir = join(rootReal, 'assets')
    const assetsInfo = await lstat(assetsDir).catch(() => null)
    if (assetsInfo && (!assetsInfo.isDirectory() || assetsInfo.isSymbolicLink())) return
    const refs = new Set(frames.flatMap((frame) => assetRefs(frame.html)))
    for (const ref of refs) {
      const parts = ref.split('/')
      if (parts.some((part) => !part || part.startsWith('.') || part.includes('\\'))) continue
      const file = await realpath(join(source, ref)).catch(() => null)
      if (!file?.startsWith(source + sep) || !(await stat(file).catch(() => null))?.isFile())
        continue
      const sourceRel = relative(source, file)
      if (sourceRel.split(sep).some((part) => part.startsWith('.'))) continue
      // Verify no existing ancestor directory under assets/ is a symlink before writing.
      let dir = assetsDir
      let safe = true
      for (const segment of parts.slice(0, -1)) {
        dir = join(dir, segment)
        const info = await lstat(dir).catch(() => null)
        if (info && (!info.isDirectory() || info.isSymbolicLink())) {
          safe = false
          break
        }
      }
      if (!safe) continue
      const to = join(assetsDir, ...parts)
      await mkdir(dirname(to), { recursive: true })
      const realDir = await realpath(dirname(to)).catch(() => null)
      if (!realDir || (realDir !== assetsDir && !realDir.startsWith(assetsDir + sep))) continue
      // Never over one of this canvas's own.
      await copyFile(file, to, constants.COPYFILE_EXCL).catch(() => undefined)
    }
  }

  /**
   * New frames, each made by its spec given those made before it: all of them or none (a frame
   * that fails takes back the ones already made), as one undo step, selected once they're on.
   */
  private async addFrames(
    specs: ((made: BoardFrameLayout[]) => NewFrame)[],
    user: boolean,
  ): Promise<BoardFrameLayout[]> {
    if (!specs.length) return []
    const room = frameLimit() - this.frames.length
    if (specs.length > room)
      throw new Error(
        `A canvas holds up to ${frameLimit()} frames, so there’s room for ${room} more, not ${specs.length}. Delete some first.`,
      )
    const redo = this.redoStack
    this.beginEdit(user)
    const step = user ? this.undoStack.at(-1) : undefined
    const made: BoardFrameLayout[] = []
    try {
      const taken = await this.takenNames()
      for (const spec of specs) {
        const { frame, home } = await this.writeFrame(spec(made), taken)
        this.addToBoard(frame, home)
        made.push(frame)
        // Seldom, as each save writes every frame of the canvas.
        if (made.length % SAVE_EVERY === 0 || made.length === specs.length) await this.write()
      }
    } catch (error) {
      this.edit = null
      // Only its own: someone else's may have come in with a save.
      const own = new Set(made.map((frame) => frame.id))
      this.setFrames(
        this.manifest.frames.filter((frame) => !own.has(frame.id)),
        this.manifest.sections,
        false,
      )
      await this.deletePages([...own])
      // Nothing changed, so there's nothing new to undo, and what was undone can still come back.
      if (step && this.undoable === step) {
        this.undoStack.pop()
        this.redoStack = redo
      }
      await this.write().catch(() => undefined)
      this.emit('change')
      throw error
    }
    for (const frame of made) this.queueCapture(frame.id)
    this.select(made.map((frame) => frame.id))
    return made
  }

  /** The pages of frames Gui took off the board, and all it knows of them. */
  private async deletePages(ids: readonly string[]) {
    for (const id of ids) this.written.delete(id)
    await this.layouts.forget(ids)
    await Promise.all(
      ids.flatMap((id) => [rm(this.framePath(id), { force: true }), this.captures.forget(id)]),
    )
  }

  /** A page of the canvas's own is there and can't be read; one behind a link outside isn't its own. */
  private async unreadable(id: string) {
    if (await leadsOutside(this.root, FRAMES_DIR, `${id}.html`)) return false
    return readFile(this.framePath(id)).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
    )
  }

  /** Off the board, and their pages deleted; the user's can be undone. */
  remove(ids: string[], user = true) {
    return this.mutations.run(() => this.removeFrames(ids, user))
  }

  private async removeFrames(ids: string[], user: boolean) {
    await this.catchUp()
    const gone = new Set(ids.filter((id) => this.has(id)))
    if (!gone.size) return
    await requireOwnFolder(this.root, FRAMES_DIR)
    const files: Record<string, string> = {}
    const pages = await aFewAtOnce([...gone], (id) => this.page(id))
    for (const [i, id] of [...gone].entries()) {
      const html = pages[i]
      if (html !== null) files[id] = html
      else if (await this.unreadable(id))
        throw new Error(
          `Gui can’t read the page of “${this.frame(id)?.name}” to bring it back later, so nothing was deleted.`,
        )
    }
    this.beginEdit(user, files)
    this.setFrames(
      this.manifest.frames.filter((frame) => !gone.has(frame.id)),
      this.manifest.sections,
      false,
    )
    this.selection = this.selection.filter((id) => !gone.has(id))
    if (this.openFrame && gone.has(this.openFrame)) this.openFrame = null
    await this.deletePages([...gone])
    await this.write()
    this.emit('change')
  }

  /**
   * A new section around `ids`, taking them out of any they were in; named "Section 2" and
   * so on unless given a name. The user's can be undone.
   */
  addSection(ids: string[], input?: string, user = true): Promise<BoardSection | null> {
    return this.mutations.run(async () => this.createSection(ids, input, user))
  }

  private createSection(ids: string[], input: string | undefined, user: boolean) {
    const members = [...new Set(ids.filter((id) => this.has(id)))]
    if (!members.length) return null
    const taken = new Set(members)
    const { sections } = this.manifest
    const name = cleanName(input) ?? `Section ${this.sections.length + 1}`
    const section = {
      id: sectionId(name, new Set(sections.map((s) => s.id))),
      name,
      frames: members,
    }
    this.beginEdit(user)
    this.setFrames(this.manifest.frames, [
      ...sections.map((s) => ({ ...s, frames: s.frames.filter((id) => !taken.has(id)) })),
      section,
    ])
    return section
  }

  /** A section's new name and, for the agent, its frames (taken out of any others). */
  updateSection(id: string, change: { name?: string; frames?: string[] }, user = true) {
    return this.mutations.run(async () => this.changeSection(id, change, user))
  }

  private changeSection(id: string, change: { name?: string; frames?: string[] }, user: boolean) {
    const section = this.section(id)
    if (!section) return
    const name = change.name === undefined ? section.name : (cleanName(change.name) ?? section.name)
    // Set exactly as asked, or not at all: a typo must not leave the section short, or empty.
    const members = change.frames && [...new Set(change.frames)]
    if (members) {
      const unknown = members.filter((frame) => !this.has(frame))
      if (unknown.length)
        throw new Error(
          `There's no frame ${unknown.join(', ')} on the canvas, so section ${id} is unchanged.`,
        )
      if (!members.length)
        throw new Error(
          `A section needs at least one frame. To remove section ${id}, use canvas_section with action delete.`,
        )
    }
    if (name === section.name && !members) return
    const taken = new Set(members)
    this.beginEdit(user)
    this.setFrames(
      this.manifest.frames,
      this.manifest.sections.map((s) => {
        const away = s.frames.filter((f) => this.missing.has(f))
        if (s.id === id) return { ...s, name, frames: members ? [...members, ...away] : s.frames }
        return members ? { ...s, frames: s.frames.filter((f) => !taken.has(f)) } : s
      }),
    )
  }

  /** Remove the groupings in one undo step, leaving their frames in place. */
  removeSection(id: string | string[], user = true) {
    const removed = new Set(typeof id === 'string' ? [id] : id)
    return this.mutations.run(async () => {
      const sections = this.manifest.sections.filter((section) => !removed.has(section.id))
      if (sections.length === this.manifest.sections.length) return
      this.beginEdit(user)
      this.setFrames(this.manifest.frames, sections)
    })
  }

  /**
   * Takes back the user's last board change; false when there's none to take back, null when nothing
   * was left of it (the message it was about is undone), so that what came before it is the last.
   */
  undo() {
    return this.mutations.run(async () => {
      if (this.deletes(this.undoable)) await this.catchUp()
      return this.step(this.undoStack, this.redoStack)
    })
  }

  /** Puts back the board change the user last undid; false or null as `undo`. */
  redo() {
    return this.mutations.run(async () => {
      if (this.deletes(this.redoStack.at(-1))) await this.catchUp()
      return this.step(this.redoStack, this.undoStack)
    })
  }

  /** Whether taking `entry` back deletes frames. */
  private deletes(entry: UndoEntry | undefined) {
    const kept = byId(entry?.before.frames ?? [])
    return !!entry && entry.after.frames.some((frame) => !kept.has(frame.id))
  }

  /** Takes back `from`'s last entry, and puts how to go back onto `to`. */
  private async step(from: UndoEntry[], to: UndoEntry[]) {
    const entry = from.at(-1)
    if (!entry || entry === this.barred) return false
    const now = this.manifest
    const undoing = from === this.undoStack
    const next = takeBack(now, entry.before, entry.after, !undoing)
    const kept = byId(next.frames)
    const added = now.frames.filter((frame) => !kept.has(frame.id))
    const left = !sameLayout(next, now) || Object.keys(entry.files).some((id) => !this.has(id))
    // Someone else wrote one of these pages since (the agent, before its change settled):
    // deleting or overwriting it would lose their work, so the board's undo ends here.
    const files = left && (await this.untouched(added, entry))
    if (files === null && undoing) {
      this.barred = entry
      return false
    }
    // Before the step is over: one that can't be written now can be tried again.
    if (files && Object.keys(entry.files).length) {
      const folder = join(this.root, FRAMES_DIR)
      // Git takes the folder away with its last page, as a message is undone.
      await mkdir(folder).catch(() => undefined)
      await putPages(folder, entry.files, (id) => this.written.set(id, textOf(entry.files[id])))
    }
    from.pop()
    // To redo, it may be the page of a message that's still undone, and is redone after this.
    if (!files) return null
    to.push({
      at: Date.now(),
      before: now,
      after: next,
      made: new Map(Object.entries(entry.files).map(([id, html]) => [id, textOf(html)])),
      files,
      bytes: Object.values(files).reduce((sum, html) => sum + Buffer.byteLength(html), 0),
    })
    trimHistory(to)
    const sizes = byId(now.frames)
    this.setFrames(next.frames, next.sections, false)
    // Pages put back, and frames whose size changes back, need new thumbnails.
    for (const frame of next.frames) {
      const was = sizes.get(frame.id)
      if (
        frame.id in entry.files ||
        (was && (was.width !== frame.width || was.height !== frame.height))
      )
        this.queueCapture(frame.id)
    }
    this.selection = this.selection.filter((id) => kept.has(id))
    if (this.openFrame && !kept.has(this.openFrame)) this.openFrame = null
    await this.deletePages(added.map((frame) => frame.id))
    // A page that was there before the change may have gone since.
    await this.syncFrames()
    await this.write()
    this.emit('change')
    return true
  }

  /**
   * The pages of `added` frames, to keep as undoing deletes them, when it can write `restoring`
   * back too: each page to delete is as it was `made`, and nothing has been written where one goes
   * back. Null when someone else wrote one since; throws when one can't be read, which may be that.
   */
  private async untouched(
    added: readonly BoardFrameLayout[],
    { made, files: restoring }: UndoEntry,
  ): Promise<Record<string, string> | null> {
    const pages: Record<string, string> = {}
    if (!added.length && !Object.keys(restoring).length) return pages
    if (await leadsOutside(this.root, FRAMES_DIR)) return null
    const read = (id: string) =>
      readFile(this.framePath(id), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
    const held = await aFewAtOnce(added, ({ id }) => read(id))
    for (const [i, frame] of added.entries()) {
      const html = held[i]
      if (html === null) continue
      if (textOf(html) !== made.get(frame.id)) return null
      pages[frame.id] = html
    }
    const back = Object.entries(restoring)
    const there = await aFewAtOnce(back, ([id]) => read(id))
    if (back.some(([, html], i) => there[i] !== null && there[i] !== html)) return null
    return pages
  }

  /**
   * Someone else changed the canvas: what the user did before it can't be undone on its own, and
   * what they undid can't be put back over it.
   */
  private barUndo() {
    this.barred = this.undoStack.at(-1) ?? null
    this.redoStack = []
  }

  private beginEdit(user: boolean, files: Record<string, string> = {}) {
    this.saveAgain = SAVE_AGAIN_MS
    this.edit = user ? this.remember(files) : null
    if (!user) this.barUndo()
  }

  /**
   * Pages in frames/ that aren't on the board and won't be: named other than a frame id
   * (`Hero.html`), or past what a canvas holds on a full one.
   */
  async ignoredPages(): Promise<IgnoredPage[]> {
    if (await leadsOutside(this.root, FRAMES_DIR)) return []
    const names = await readdir(join(this.root, FRAMES_DIR)).catch(() => [] as string[])
    const full = this.frames.length >= frameLimit()
    return names
      .filter((file) => file.endsWith('.html'))
      .sort()
      .flatMap((file): IgnoredPage[] => {
        const id = file.slice(0, -'.html'.length)
        if (!isFrameId(id)) return [{ file, reason: 'name' }]
        return full && !this.has(id) ? [{ file, reason: 'full' }] : []
      })
  }

  async captureNow(id: string) {
    await this.captures.thumbnail(id, true)
  }

  thumbPath(id: string) {
    return this.captures.path(id)
  }

  /** Part of a frame rendered sharp for the board zoomed in; never saved (`BoardCaptures.sharpen`). */
  sharpen(request: SharpRequest) {
    return this.captures.sharpen(request)
  }

  // Keeping in step with the files

  private remember(files: Record<string, string> = {}) {
    const bytes = Object.values(files).reduce((sum, html) => sum + Buffer.byteLength(html), 0)
    const now = this.manifest
    const entry: UndoEntry = {
      at: Date.now(),
      before: now,
      after: now,
      made: new Map(),
      files,
      bytes,
    }
    this.undoStack.push(entry)
    trimHistory(this.undoStack)
    // A new change of the user's: what they undid before it doesn't come back.
    this.redoStack = []
    return entry
  }

  private setFrames(frames: BoardFrameLayout[], sections = this.manifest.sections, save = true) {
    this.manifest = { ...this.manifest, frames, sections: cleanSections(sections, frames) }
    if (this.edit) this.edit.after = this.manifest
    if (save) this.scheduleSave(0)
    this.emit('change')
  }

  /**
   * Looks which frames have their page, and puts pages without a frame on the board. A frames
   * folder that's gone is a board with no pages; one that can't be read, or is a link out of the
   * canvas, leaves the board as it is.
   */
  private async syncFrames() {
    if (await leadsOutside(this.root, FRAMES_DIR)) return
    let names: string[]
    try {
      names = await readdir(join(this.root, FRAMES_DIR))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error("[gui] couldn't read the canvas's frames; keeping them as they are", error)
        return
      }
      names = []
    }
    const files = new Set(
      names
        .filter((file) => file.endsWith('.html'))
        .map((file) => file.slice(0, -'.html'.length))
        .filter(isFrameId),
    )
    this.manifest = this.without((frame) => this.found.has(frame) && !files.has(frame.id))
    const missing = this.manifest.frames.filter(({ id }) => !files.has(id)).map(({ id }) => id)
    if (missing.length !== this.missing.size || missing.some((id) => !this.missing.has(id)))
      this.missing = new Set(missing)
    const known = byId(this.manifest.frames)
    if (this.frames.length < frameLimit()) this.join([...files].filter((id) => !known.has(id)))
  }

  /** The canvas without the frames that are to `go`; as it is when none are */
  private without(go: (frame: BoardFrameLayout) => boolean): BoardManifest {
    const { manifest } = this
    const frames = manifest.frames.filter((frame) => !go(frame))
    if (frames.length === manifest.frames.length) return manifest
    return { ...manifest, frames, sections: cleanSections(manifest.sections, frames) }
  }

  /** Pages without a frame go on the board, as many as there's room for. */
  private join(ids: readonly string[]) {
    if (!ids.length) return
    const { frames } = this.board
    const room = frameLimit() - frames.length
    // Those an older Gui left out of the manifest go back where they were.
    const back = this.layouts.restore(ids, { frames, sections: this.manifest.sections }, room)
    const on = [...frames, ...back.frames]
    // Sections, with the room around their frames, are in the way as frames are.
    const areas = back.sections.flatMap((section) => sectionBounds(section, on) ?? [])
    const placed = new Set(back.frames.map((frame) => frame.id))
    const size = { width: 1440, height: 900 }
    const others = ids.filter((id) => !placed.has(id)).sort()
    for (const id of others.slice(0, frameLimit() - on.length)) {
      const last = on.at(-1)
      // After the one before it, until there's more than a row of them (`placeFrame`).
      const after = last && on.length < ROW_FRAMES ? [last] : []
      on.push({ id, name: id, ...placeFrame([...on, ...areas], size, after), ...size })
    }
    const joined = on.slice(frames.length)
    for (const frame of joined) this.found.add(frame)
    this.manifest = {
      ...this.manifest,
      frames: [...this.manifest.frames, ...joined],
      sections: back.sections,
    }
  }

  private watch() {
    const onRoot = (file: string | null) => {
      if (file === BOARD_MANIFEST) {
        this.settle('manifest', () => this.resync())
        return
      }
      // Undoing a turn can put the whole frames folder back.
      if (!file || file === FRAMES_DIR) this.settle('frames', () => this.resync())
      const path = file?.replaceAll('\\', '/')
      if (path?.startsWith(`${FRAMES_DIR}/`) && path.endsWith('.html')) {
        const id = path.slice(FRAMES_DIR.length + 1, -'.html'.length)
        if (isFrameId(id)) {
          this.settle(`frame:${id}`, () => this.onFrameFile(id))
          return
        }
      }
      if (!file || isBoardAsset(file))
        this.settle('assets', async () => {
          if (await this.captures.invalidateAssets())
            for (const frame of this.frames) this.emit('frameChanged', frame.id)
        })
    }
    try {
      const watcher = watch(this.root, { recursive: true }, (_event, file) => onRoot(file))
      watcher.on('error', (error) => console.error('[gui] canvas watcher failed', error))
      this.watchers.push(watcher)
    } catch (error) {
      console.error('[gui] could not watch the canvas', error)
    }
  }

  private settle(key: string, run: () => Promise<unknown>) {
    if (this.disposed) return
    const timer = this.timers.get(key)
    if (timer) clearTimeout(timer)
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key)
        if (!this.disposed)
          this.mutations
            .run(run)
            .catch((error: unknown) => console.error('[gui] canvas sync failed', error))
      }, SETTLE_MS),
    )
  }

  private async onFrameFile(id: string) {
    const exists = await stat(this.framePath(id)).then(
      (info) => info.isFile(),
      () => false,
    )
    const on = this.has(id)
    if (exists !== on) {
      // A full canvas takes no more, however many land in its folder: it isn't read for each.
      if (on || this.frames.length < frameLimit()) await this.resync()
      return
    }
    if (!exists) return
    // Someone else rewrote a page of Gui's (the agent, by hand): undoing the user's earlier board
    // changes could now delete what they wrote. What they undid looks at its own pages (`step`).
    const html = await readFile(this.framePath(id), 'utf8').catch(() => null)
    const rewritten = html !== null && textOf(html) !== this.written.get(id)
    if (rewritten && this.written.delete(id)) this.barred = this.undoStack.at(-1) ?? null
    // Rewritten just as it was, its thumbnail stays (and so does the one shown live).
    if (rewritten && (await this.captures.shows(id))) return
    if (rewritten && this.port && !this.disposed) void this.captures.refresh(id)
    else await this.captures.written(id)
    this.emit('frameChanged', id)
  }

  /** Takes in what others did in the canvas's folder: its layout first, then its pages. */
  private async resync() {
    const before = this.board
    const name = this.name
    // While that can't be read nothing is saved over it (`write`), but pages come and go.
    await this.takeTheirs().catch((error: unknown) =>
      console.error('[gui] could not read the canvas; keeping it as it is', error),
    )
    await this.syncFrames()
    if (this.board !== before || this.name !== name) this.follow(before.frames)
    await this.write()
  }

  /**
   * `canvas.json` as someone else wrote it (git, the agent by hand, an undone turn) is the canvas,
   * with what the user changed since it was last saved done to it too. False when nobody did.
   */
  private async takeTheirs() {
    const theirs = await this.file.read()
    if (!theirs) return false
    const { file, manifest } = this
    let next = this.layouts.withoutFound(theirs)
    if (!file.holds(manifest)) {
      // A page that was found before its frame came in with theirs is where they have it.
      const [had, has] = [byId(file.known.frames), byId(next.frames)]
      const frames = manifest.frames.filter(({ id }) => had.has(id) || !has.has(id))
      next = mergeLayout(next, file.known, { ...manifest, frames })
    }
    this.manifest = { ...next, camera: this.viewFile ? theirs.camera : manifest.camera }
    file.observe(theirs)
    this.barUndo()
    return true
  }

  /**
   * Before pages are deleted. Someone else's save ends what ⌘Z can bring back (`takeTheirs`): taken
   * in only as the deletion is saved, it would end with those pages.
   */
  private async catchUp() {
    await this.resync().catch((error: unknown) => console.error('[gui] canvas sync failed', error))
  }

  /** What goes with the board being another than when it had the frames `before`. */
  private follow(before: readonly BoardFrameLayout[]) {
    for (const { id } of before) if (!this.has(id)) void this.captures.forget(id)
    this.selection = this.selection.filter((id) => this.has(id))
    if (this.openFrame && !this.has(this.openFrame)) this.openFrame = null
    const was = byId(before)
    for (const { id, width, height } of this.frames) {
      const last = was.get(id)
      if (last?.width !== width || last.height !== height) this.queueCapture(id)
      if (!last) this.emit('frameChanged', id)
    }
    this.emit('change')
  }

  private scheduleSave(delay = 500) {
    if (this.disposed) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.mutations
        .run(() => this.write())
        .catch((error: unknown) => console.error('[gui] failed to save the canvas', error))
    }, delay)
  }

  private async saveView() {
    if (this.viewTimer) clearTimeout(this.viewTimer)
    this.viewTimer = null
    if (!this.viewFile || !this.view) return
    try {
      await mkdir(dirname(this.viewFile), { recursive: true, mode: 0o700 })
      await writeFileAtomic(this.viewFile, JSON.stringify(this.view))
    } catch (error) {
      console.error('[gui] failed to save where the canvas was looking', error)
    }
  }

  /**
   * Has the canvas and its `canvas.json` say what's in the folder now, not once that has settled:
   * as a turn ends, and before a commit or an undone turn's layout.
   */
  save() {
    return this.mutations.run(async () => {
      await this.resync()
      await this.write(true)
    })
  }

  /**
   * Undoing or redoing a message does its part to the canvas (canvas-undo.ts). What the user did
   * before that message can then be undone again: nothing of it is in the way any more.
   */
  relayout(change: (now: BoardManifest) => BoardManifest) {
    return this.mutations.run(async () => {
      await this.catchUp()
      const before = this.frames
      this.manifest = change(this.manifest)
      this.barred = null
      // Pages it wrote are nobody else's change either, once the watcher tells of them.
      this.written.clear()
      await this.syncFrames()
      this.follow(before)
      await this.write()
    })
  }

  /**
   * Saves what changed, and pages found without a frame with that or with `all`. A `canvas.json`
   * that's gone is put back at once in a canvas of Gui's own. In a folder of the user's, git may
   * have taken it away with the branch, and couldn't switch back over a new one: there that waits
   * too, and for a page to be there. One that fails is tried again later, for about a minute.
   */
  private async write(all = false) {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    // Before the canvas is read, this is a placeholder: saving it would replace the canvas.
    if (!this.loaded) return
    try {
      await this.writeDue(all)
      this.saveAgain = SAVE_AGAIN_MS
    } catch (error) {
      if (!this.saveTimer && this.saveAgain <= SAVE_AGAIN_LAST_MS) this.scheduleSave(this.saveAgain)
      this.saveAgain *= 2
      throw error
    }
  }

  private async writeDue(all: boolean) {
    const { file } = this
    while (true) {
      this.layouts.keep(this.manifest, this.frames.length)
      const due = all ? this.manifest : this.without((frame) => this.found.has(frame))
      const lost = file.gone && (all || !this.viewFile)
      if (file.holds(due) && !lost) return
      const before = this.frames
      if (await this.takeTheirs()) {
        await this.syncFrames()
        this.follow(before)
        continue
      }
      if (file.gone && this.viewFile) {
        await this.syncFrames()
        this.follow(before)
        const empty = !this.frames.length
        if (empty && (this.manifest.frames.length || file.holds(this.manifest))) return
        // A new file is of what's there.
        this.manifest = { ...this.manifest, ...this.board }
      }
      this.fit()
      if (await file.save(this.manifest)) {
        this.found = new WeakSet()
        return
      }
    }
  }

  /**
   * As it's written: a full canvas lets go of frames without a page first, and they come last when
   * an older Gui, which takes the first HELD_BEFORE, has room for all that are on the board.
   */
  private fit() {
    const away = this.manifest.frames.filter(({ id }) => this.missing.has(id))
    const over = this.manifest.frames.length - frameLimit()
    if (over > 0) {
      const go = new Set(away.slice(0, over))
      this.manifest = this.without((frame) => go.has(frame))
    } else if (this.manifest.frames.length > HELD_BEFORE && this.frames.length <= HELD_BEFORE)
      this.manifest = { ...this.manifest, frames: [...this.frames, ...away] }
    // Said with what else there is to save, never a reason to write the file.
    if (this.layouts.large) this.manifest = { ...this.manifest, large: true }
  }

  // Serving its pages

  private async serve() {
    const server = createServer((req, res) => {
      const dest = req.headers['sec-fetch-dest']
      void this.respond(req.url ?? '/', req.method ?? 'GET', req.headers.host, String(dest ?? ''))
        .then(({ status, type, body }) => {
          res.writeHead(status, {
            'Content-Type': type,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          })
          res.end(req.method === 'HEAD' ? undefined : body)
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(500)
          res.end()
        })
    })
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', () => done())
    })
    this.server = server
    this.port = (server.address() as AddressInfo).port
  }

  private async respond(url: string, method: string, host: string | undefined, dest: string) {
    const notFound = { status: 404, type: 'text/plain; charset=utf-8', body: 'Not found' }
    if (method !== 'GET' && method !== 'HEAD') return { ...notFound, status: 405 }
    // Only on the canvas's own host: never as 127.0.0.1, which the user's apps' cookies are for.
    if (host !== new URL(this.origin).host) return notFound
    let path: string
    try {
      path = decodeURIComponent(url.split(/[?#]/)[0])
    } catch {
      return { status: 400, type: 'text/plain; charset=utf-8', body: 'Bad request' }
    }
    const prefix = `/${this.token}/`
    const given = Buffer.from(path.slice(0, prefix.length))
    const expected = Buffer.from(prefix)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return notFound
    const rest = path.slice(prefix.length)
    // Nothing hidden: a canvas in a repo of its own has `.git` beside its frames, and a folder
    // of the user's may hold `.env` and the like. Frames never need them.
    if (rest.split(/[/\\]/).some((part) => part.startsWith('.'))) return notFound
    // Only inside the canvas's folder, symbolic links included, and never its manifest.
    const file = resolve(this.root, rest)
    if (!file.startsWith(this.root + sep) || file === join(this.root, BOARD_MANIFEST))
      return notFound
    // Asked for, there or not: a thumbnail is made again when a file its page asked for changes.
    this.captures.served(rest, dest)
    const real = await realpath(file).catch(() => null)
    const root = await realpath(this.root).catch(() => this.root)
    if (!real?.startsWith(root + sep) || real === join(root, BOARD_MANIFEST)) return notFound
    // Re-check hidden segments after resolving symlinks so `assets/x -> ../.env` cannot bypass it.
    const realRel = relative(root, real)
    if (
      !realRel ||
      realRel.startsWith('..') ||
      isAbsolute(realRel) ||
      realRel.split(sep).some((part) => part.startsWith('.'))
    )
      return notFound
    this.captures.served(realRel, dest)
    const info = await stat(real).catch(() => null)
    if (!info?.isFile()) return notFound
    const type = CONTENT_TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream'
    return { status: 200, type, body: await readFile(real) }
  }

  // Capture work is owned separately and globally bounded across boards.

  private queueCapture(id: string) {
    if (!this.port || this.disposed) return
    void this.captures.thumbnail(id)
  }

  screenshot(id: string, scale = 1, unfinished?: () => void): Promise<NativeImage> {
    return this.captures.screenshot(id, scale, unfinished)
  }

  pdf(id: string): Promise<Buffer> {
    return this.captures.pdf(id)
  }

  dispose(): Promise<void> {
    if (this.completion) return this.completion
    this.disposed = true
    for (const watcher of this.watchers) watcher.close()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    const view = this.viewTimer ? this.saveView() : Promise.resolve()
    const captures = this.captures.dispose()
    // Accepted file mutations finish before the last manifest snapshot is acknowledged.
    this.completion = this.mutations.close().then(async () => {
      try {
        await this.lastWrite()
      } finally {
        this.server?.close()
        this.server = null
        await Promise.all([captures, view, this.layouts.flush()])
      }
    })
    return this.completion
  }

  private async lastWrite() {
    // One broken or deleted just before closing is put right now, rather than left for the next
    // open. One that can't be read may well be good.
    await this.file.read().catch(() => undefined)
    await this.write(true).catch(async (error: unknown) => {
      if (this.file.holds(this.manifest)) throw error
      // What the user changed isn't lost to a file that can't be read to the last.
      await writeManifest(this.root, this.manifest)
    })
  }
}
