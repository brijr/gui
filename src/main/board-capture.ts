import { createHash, randomBytes } from 'node:crypto'
import { access, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NativeImage } from 'electron'
import {
  type BoardFrameLayout,
  byId,
  FRAME_MAX,
  FRAMES_DIR,
  frameLimit,
  isSharpRequest,
  MID_THUMB_WIDTH,
  type SharpRequest,
  SMALL_THUMB_WIDTH,
  THUMB_DENSITY,
  THUMB_MAX_HEIGHT,
  THUMB_WIDTH,
  thumbScaleOf,
  thumbWidthOf,
} from '../shared/board'
import { MAX_GONE_PICTURE_BYTES } from '../shared/bounded'
import type { BoardRect } from '../shared/coords'
import { replaceFile, writeFileAtomic } from './atomic-file'
import {
  boardAssetSignature,
  isBoardAsset,
  pageSignature,
  pageText,
  UsedAssets,
} from './board-assets'
import {
  BoardCaptureQueue,
  boardCaptureQueue,
  CAPTURE_PRIORITY,
  type CaptureJob,
} from './board-capture-queue'

/**
 * A frame's page stopped responding while it was rendered (most likely a script that never
 * ends), so it was stopped rather than left holding the capture queue.
 */
export class UnresponsiveFrameError extends Error {
  constructor(id: string) {
    super(
      `Frame ${id}'s page didn't respond, so it was stopped: most likely a script on it never finishes (an infinite loop). Fix its script, then try again.`,
    )
    this.name = 'UnresponsiveFrameError'
  }
}

/** The page was there, but its picture didn't come: the computer was too busy, as at a first start. */
export class MissedPictureError extends Error {
  constructor(id: string) {
    super(`Couldn’t render frame ${id}.`)
    this.name = 'MissedPictureError'
  }
}

/** For a page still waiting for a file (a photo on a slow line) when its time is up. */
export interface LateFiles {
  /** Its time is longer */
  patient: boolean
  /** It's drawn without that file, and this called */
  unfinished: () => void
}

export interface BoardCaptureRenderer {
  /**
   * The frame's page, its top `maxHeight` CSS pixels at most; null when it couldn't be
   * rendered, UnresponsiveFrameError when the page hung and was stopped, and MissedPictureError
   * when it was there but its picture didn't come. A page that still waits for a file (a photo on
   * a slow line) when its time is up can't be, unless `late` says what to do.
   */
  render(
    frame: BoardFrameLayout,
    url: string,
    scale: number,
    signal: AbortSignal,
    maxHeight: number,
    late?: LateFiles,
  ): Promise<NativeImage | null>
  /**
   * Part of the page, `clip` in its CSS pixels, laid out as `render` lays it out (`scale`,
   * `maxHeight`) and rasterized `zoom` times denser than that: a PNG, or null as `render`.
   */
  region(
    frame: BoardFrameLayout,
    url: string,
    scale: number,
    clip: SharpRequest['rect'],
    zoom: number,
    signal: AbortSignal,
    maxHeight: number,
  ): Promise<Buffer | null>
  /**
   * The page as one PDF page the size of the frame's page (top `maxHeight` CSS pixels at most),
   * no margins; null as `render`.
   */
  pdf(
    frame: BoardFrameLayout,
    url: string,
    signal: AbortSignal,
    maxHeight: number,
  ): Promise<Buffer | null>
  dispose(): void
}

/**
 * JPEG quality of the saved thumbnails. Captured at 2×, small text survives JPEG's halved
 * colour resolution; above this, files grow fast for little a screen shows.
 */
const THUMB_QUALITY = 82

interface CaptureHost {
  root: string
  thumbs: string
  frames(): readonly BoardFrameLayout[]
  frame(id: string): BoardFrameLayout | null
  url(id: string): string
  /** The part of the board in the window, as last known; null when it isn't, or all of it shows */
  view(): BoardRect | null
  changed(id: string): void
}

/** Older captures could have been saved before images were decoded. */
const CAPTURE_VERSION = 2
/** Coalesce burst thumbnail metadata writes to one atomic flush per burst (and on dispose). */
const CACHE_WRITE_DEBOUNCE_MS = 250
/**
 * While more captures wait, it's written this seldom: it holds every frame, so one write for each
 * of hundreds would write it hundreds of times over. Lost in a crash, those are made again.
 */
const CACHE_WRITE_BUSY_MS = 5000

/** Pictures of frames that came back looked at together, for a slow disk. */
const LOOKS_AT_ONCE = 8
/** How long one shown again waits for others, to be told of together: a frame of the screen */
const TELL_MS = 16
/** What a picture counts for when an older Gui made it, which didn't note its size: a large one */
const UNKNOWN_BYTES = 1024 * 1024

const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

interface CachedThumbnail {
  captureVersion?: number
  /** Names of the shared files its page may have used; without them, it may have used any */
  uses?: string[]
  /** The signature of those files, or of all of them */
  assets: string
  page: string
  /** The page's text, hashed: written again as it was (a git checkout), it needs no new one */
  text?: string
  /** Its picture lacks a file that hadn't arrived: the assets and page it had its other try with */
  lacking?: string
  width: number
  height: number
  /** THUMB_WIDTH when it was made; thumbnails from a smaller limit are made again */
  thumbWidth?: number
  /** SMALL_THUMB_WIDTH when it was made; without a small copy, it's made again */
  smallWidth?: number
  /** MID_THUMB_WIDTH when it was made; a wide thumbnail without its middle copy is made again */
  midWidth?: number
  /** THUMB_DENSITY when it was made; one captured at 1× is made again */
  density?: number
  /** What its files take on the disk */
  bytes?: number
}

/** The picture of a frame that left the board, in case it comes back (`BoardCaptures.gone`) */
interface GonePicture {
  cached: CachedThumbnail
  uses: UsedAssets | undefined
}

interface ThumbnailRequest {
  job: CaptureJob<void>
  started: boolean
  /** The page it's rendering, once it knows */
  page: string | null
  /** Asked for again as it was already rendering that page: tried once more if it fails */
  again: boolean
  /**
   * The other try of a page whose picture lacks a file: it waits longer for it, but goes last and
   * gives way to anything else
   */
  patient: boolean
}

/** Owns capture lifetime, prioritization, and freshness, independently of board mutations. */
export class BoardCaptures {
  private assets = ''
  /** Each shared file's part of `assets`, by name */
  private names = new Map<string, string>()
  /** What each frame's page has asked the canvas's server for as it was captured, since opening */
  private uses = new Map<string, UsedAssets>()
  /**
   * What scripts fetched themselves. They can store it, and another page of the canvas use it
   * without asking the server: it counts for every frame captured from then on.
   */
  private readonly kept = new UsedAssets()
  /** Captures under way, each with its frame's `uses` */
  private rendering = new Set<{ id: string; uses: UsedAssets }>()
  /** Frames whose thumbnail was asked for and isn't in: waiting, being made, or failed */
  private due = new Set<string>()
  private cache: Record<string, CachedThumbnail> = {}
  private captured = new Set<string>()
  /**
   * Each thumbnail's version, in its URL. They start from when this opening began, so a URL
   * never repeats across openings and the board never shows an image it cached before.
   */
  private readonly firstVersion = Date.now()
  private versions = new Map<string, number>()
  /** Frames whose page hung, by the assets and page they hung with: not tried again until one changes */
  private hung = new Map<string, string>()
  /**
   * Frames whose picture didn't come, or lacks a file that hadn't arrived, likewise: they get one
   * more try, after the others
   */
  private missed = new Map<string, string>()
  /** Frames rewritten by someone else (the agent) whose new thumbnail is being made */
  private refreshing = new Set<string>()
  /** Thumbnails being deleted, so a new capture of the same frame lands after */
  private removing = new Map<string, Promise<void>>()
  /**
   * Pictures of frames that left the board since it opened, the longest gone first: deleted ones
   * come back with ⌘Z, others with their git branch. Their files stay where they were until then,
   * up to MAX_GONE_PICTURE_BYTES, or until the canvas closes.
   */
  private gone = new Map<string, GonePicture>()
  /** Frames that came back, while it's looked whether their picture is still right */
  private returning = new Map<string, Promise<void>>()
  private readonly looks = new BoardCaptureQueue(LOOKS_AT_ONCE)
  /** The shared files being looked at for those that came back */
  private looking: Promise<Map<string, string>> | null = null
  private telling: ReturnType<typeof setTimeout> | null = null
  private revisions = new Map<string, number>()
  private thumbnails = new Map<string, ThumbnailRequest>()
  private jobs = new Set<CaptureJob<unknown>>()
  private disposed = false
  private completion: Promise<void> | null = null
  private cacheDirty = false
  private cacheTimer: ReturnType<typeof setTimeout> | null = null
  private cacheFlush: Promise<void> = Promise.resolve()

  constructor(
    private readonly host: CaptureHost,
    private readonly renderer: BoardCaptureRenderer,
    private readonly queue: BoardCaptureQueue = boardCaptureQueue,
  ) {}

  private get cachePath() {
    return join(this.host.thumbs, 'cache.json')
  }

  path(id: string) {
    return join(this.host.thumbs, `${id}.jpg`)
  }

  /** The copy the board shows zoomed out, SMALL_THUMB_WIDTH wide. */
  private smallPath(id: string) {
    return join(this.host.thumbs, `${id}.small.jpg`)
  }

  /** The copy the board shows at middle zooms, MID_THUMB_WIDTH wide: only a wider thumbnail has one. */
  private midPath(id: string) {
    return join(this.host.thumbs, `${id}.mid.jpg`)
  }

  status(id: string) {
    return {
      version: this.versions.get(id) ?? this.firstVersion,
      captured: this.captured.has(id),
      rendering: this.refreshing.has(id),
    }
  }

  /**
   * Someone else rewrote the frame's page (the agent): its thumbnail is made again, and the
   * board says so on its old one until the new one is in.
   */
  refresh(id: string): Promise<void> {
    if (this.disposed || !this.host.frame(id)) return Promise.resolve()
    if (this.captured.has(id) && !this.refreshing.has(id)) {
      this.refreshing.add(id)
      this.host.changed(id)
    }
    return this.thumbnail(id)
  }

  /** The frame's capture is done, made or not: the board stops saying it's rendering. */
  private settled(id: string) {
    if (this.refreshing.delete(id) && !this.disposed) this.host.changed(id)
  }

  /**
   * The canvas's server was asked for a file, there or not. Any page being captured may be the
   * one asking. `dest` is what for (Sec-Fetch-Dest).
   */
  served(path: string, dest: string | undefined) {
    for (const { id, uses } of this.rendering) {
      uses.add(path)
      // Another frame's page (in an iframe, say) isn't among the shared files looked at.
      if (!isBoardAsset(path) && path.replaceAll('\\', '/') !== `${FRAMES_DIR}/${id}.html`)
        uses.all = true
    }
    // A service worker can answer for the server from here on.
    if (dest === 'serviceworker') this.kept.all = true
    else if (!dest || dest === 'empty' || dest.endsWith('worker')) this.kept.add(path)
  }

  /**
   * How much a frame's thumbnail matters, as it's its turn: those in view first, then pages just
   * rewritten, then the rest by how near they are.
   */
  private priority(id: string): number {
    const frame = this.host.frame(id)
    const view = this.host.view()
    if (!frame || !view) return CAPTURE_PRIORITY.visible
    const beyond = (at: number, size: number, from: number, across: number) =>
      Math.max(0, from - (at + size), at - (from + across))
    const away = Math.hypot(
      beyond(frame.x, frame.width, view.x, view.width),
      beyond(frame.y, frame.height, view.y, view.height),
    )
    if (away === 0) return CAPTURE_PRIORITY.visible
    if (this.refreshing.has(id)) return CAPTURE_PRIORITY.rewritten
    return CAPTURE_PRIORITY.background - away / (away + FRAME_MAX)
  }

  private pagePath(id: string) {
    return join(this.host.root, FRAMES_DIR, `${id}.html`)
  }

  /** Whether `cached` is of a frame this size, made as they're made now, from these shared files. */
  private madeAsNow(
    cached: CachedThumbnail | undefined,
    frame: BoardFrameLayout,
    names = this.names,
  ) {
    return (
      cached?.captureVersion === CAPTURE_VERSION &&
      cached.assets === this.signature(cached.uses, names) &&
      cached.width === frame.width &&
      cached.height === frame.height &&
      cached.thumbWidth === THUMB_WIDTH &&
      cached.smallWidth === SMALL_THUMB_WIDTH &&
      cached.midWidth === MID_THUMB_WIDTH &&
      cached.density === THUMB_DENSITY
    )
  }

  /**
   * Whether the frame's thumbnail is of its page as it is now. A page written again with the same
   * text (switching branches and back, an agent's rewrite that changed nothing) still is.
   */
  async shows(id: string): Promise<boolean> {
    await this.returning.get(id)
    const frame = this.host.frame(id)
    const cached = this.cache[id]
    if (!frame || !cached || this.due.has(id) || !this.madeAsNow(cached, frame)) return false
    const page = await pageSignature(this.pagePath(id))
    if (!page) return false
    if (page === cached.page) return true
    if (!cached.text || cached.text !== (await pageText(this.pagePath(id)))) return false
    if (this.disposed || this.cache[id] !== cached) return false
    this.cache[id] = { ...cached, page }
    this.scheduleCacheWrite()
    return true
  }

  /** The shared files as they are now: those with these names, or all of them. */
  private signature(uses: string[] | undefined, names = this.names) {
    if (!Array.isArray(uses)) return this.assets
    const files = uses.map((name) => names.get(name) ?? null)
    return createHash('sha256').update(JSON.stringify(files)).digest('hex')
  }

  async open() {
    const [assets, text] = await Promise.all([
      boardAssetSignature(this.host.root, this.names),
      readFile(this.cachePath, 'utf8').catch(() => null),
    ])
    if (this.disposed) return
    this.assets = assets
    try {
      const parsed: unknown = JSON.parse(text ?? '{}')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        this.cache = parsed as Record<string, CachedThumbnail>
    } catch {
      // Missing or damaged cache metadata only means recapturing thumbnails.
    }
    const files = await this.sweep()
    if (this.disposed) return
    for (const [id, { lacking }] of Object.entries(this.cache))
      if (typeof lacking === 'string') this.missed.set(id, lacking)
    const frames = this.host.frames()
    const fresh = await Promise.all(
      frames.map((frame) => {
        if (!files.has(`${frame.id}.jpg`)) return false
        this.captured.add(frame.id)
        const mid = thumbWidthOf(frame.width) <= MID_THUMB_WIDTH || files.has(`${frame.id}.mid.jpg`)
        return mid && files.has(`${frame.id}.small.jpg`) && this.shows(frame.id)
      }),
    )
    if (this.disposed) return
    for (const [i, frame] of frames.entries()) if (!fresh[i]) void this.thumbnail(frame.id)
  }

  /**
   * The thumbnails there are, without those of frames no longer on the board (deleted while it
   * was closed) and temp files: those are deleted.
   */
  private async sweep() {
    const frames = byId(this.host.frames())
    const files = new Set(await readdir(this.host.thumbs).catch(() => [] as string[]))
    const owner = (file: string) => file.replace(/(\.small|\.mid)?\.jpg$/, '')
    const stale = [...files].filter(
      (file) => file.endsWith('.tmp') || (file.endsWith('.jpg') && !frames.has(owner(file))),
    )
    await Promise.all(
      stale.map((file) => {
        files.delete(file)
        return rm(join(this.host.thumbs, file), { force: true }).catch(() => undefined)
      }),
    )
    for (const id of Object.keys(this.cache)) if (!frames.has(id)) delete this.cache[id]
    return files
  }

  /** Coalesce waiting work, but invalidate an active render and queue its replacement. */
  thumbnail(id: string, interactive = false, patient = false): Promise<void> {
    if (this.disposed || !this.host.frame(id)) return Promise.resolve()
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1)
    this.due.add(id)
    if (this.gone.has(id))
      return this.cameBack(id).then(() =>
        this.due.has(id) ? this.thumbnail(id, interactive, patient) : undefined,
      )
    const existing = this.thumbnails.get(id)
    if (existing && !existing.started) {
      if (existing.patient && !patient) {
        // Its page changed as its other try waited: its turn is a new page's.
        existing.patient = false
        existing.job.promote(CAPTURE_PRIORITY.last)
      }
      if (interactive) existing.job.promote(CAPTURE_PRIORITY.interactive)
      return existing.job.done.catch(() => undefined).then(() => undefined)
    }
    const request: ThumbnailRequest = {
      started: false,
      page: null,
      again: false,
      patient,
      job: this.queue.schedule(
        interactive
          ? CAPTURE_PRIORITY.interactive
          : () => (request.patient ? CAPTURE_PRIORITY.last : this.priority(id)),
        async (signal) => {
          request.started = true
          await this.capture(id, signal, request)
          // It gave way: it starts over once nothing else waits.
          if (signal.aborted && request.patient && this.thumbnails.get(id) === request)
            void this.thumbnail(id, false, true)
        },
        () => request.patient,
      ),
    }
    this.thumbnails.set(id, request)
    this.track(request.job)
    return request.job.done
      .catch((error: unknown) => console.error(`[gui] could not capture frame ${id}`, error))
      .finally(() => {
        if (this.thumbnails.get(id) !== request) return
        this.thumbnails.delete(id)
        if (request.again && this.due.has(id)) void this.thumbnail(id)
        else this.settled(id)
      })
      .then(() => undefined)
  }

  /**
   * The watcher saw the frame's page as Gui itself wrote it, and asked for its thumbnail then:
   * it's made again only if that was of another page or failed.
   */
  async written(id: string) {
    await this.returning.get(id)
    const page = await pageSignature(this.pagePath(id))
    const request = this.thumbnails.get(id)
    if (request && !request.started) return
    // One yet to look at its page checks it again once rendered.
    const made = request ? (request.page ?? page) : this.due.has(id) ? null : this.cache[id]?.page
    if (!page || made !== page) void this.thumbnail(id)
    else if (request) request.again = true
  }

  /** Whether a shared file changed. The frames that may use one that did are captured again. */
  async invalidateAssets(): Promise<boolean> {
    const names = new Map<string, string>()
    const next = await boardAssetSignature(this.host.root, names)
    if (this.disposed || next === this.assets) return false
    this.assets = next
    this.names = names
    for (const { id } of this.host.frames()) {
      const cached = this.cache[id]
      // One being captured may be yet to ask for the file, or have the old one: it starts again.
      if (this.due.has(id) || !cached || cached.assets !== this.signature(cached.uses))
        void this.thumbnail(id)
    }
    return true
  }

  /**
   * The frame left the board: its capture stops. Its thumbnail is deleted, unless it's good enough
   * to be shown again should the frame come back.
   */
  forget(id: string): Promise<void> {
    const gone = this.gone.get(id) ?? this.worthKeeping(id)
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1)
    this.thumbnails.get(id)?.job.cancel()
    this.thumbnails.delete(id)
    this.captured.delete(id)
    this.refreshing.delete(id)
    this.hung.delete(id)
    this.missed.delete(id)
    this.uses.delete(id)
    this.due.delete(id)
    delete this.cache[id]
    if (!gone) return this.deletePicture(id)
    this.gone.set(id, gone)
    const size = ({ cached }: GonePicture) => cached.bytes ?? UNKNOWN_BYTES
    let bytes = [...this.gone.values()].reduce((sum, picture) => sum + size(picture), 0)
    for (const [oldest, picture] of this.gone) {
      if (bytes <= MAX_GONE_PICTURE_BYTES && this.gone.size <= frameLimit()) break
      // One that came back is being looked at.
      if (this.returning.has(oldest)) continue
      bytes -= size(picture)
      this.gone.delete(oldest)
      void this.deletePicture(oldest)
    }
    return Promise.resolve()
  }

  /**
   * The frame's picture, when all it was made from is known: its page, and the shared files that
   * page asked for. Not one being made again, nor one of a page that may have used anything, as
   * one showing another frame's page may.
   */
  private worthKeeping(id: string): GonePicture | null {
    const cached = this.cache[id]
    if (this.disposed || this.due.has(id) || !this.captured.has(id)) return null
    return cached?.text && Array.isArray(cached.uses) ? { cached, uses: this.uses.get(id) } : null
  }

  private deletePicture(id: string): Promise<void> {
    const removal = Promise.all([
      rm(this.path(id), { force: true }),
      rm(this.smallPath(id), { force: true }),
      rm(this.midPath(id), { force: true }),
    ]).then(
      () => undefined,
      () => undefined,
    )
    this.removing.set(id, removal)
    void removal.then(() => {
      if (this.removing.get(id) === removal) this.removing.delete(id)
    })
    return removal
  }

  /** A frame that was gone is back: done once its picture is shown again, or deleted. */
  private cameBack(id: string): Promise<void> {
    const under = this.returning.get(id)
    if (under) return under
    const names = this.assetsNow()
    const job = this.looks.schedule(0, () => this.showAgain(id, names))
    this.track(job)
    const looked = job.done
      .catch(() => false)
      .then((shown) => {
        this.returning.delete(id)
        // Gone again in the meantime, it's kept; closing deletes them all.
        if (shown || this.disposed || !this.host.frame(id)) return
        this.gone.delete(id)
        void this.deletePicture(id)
      })
    this.returning.set(id, looked)
    return looked
  }

  /**
   * Shows the picture of a frame that came back, if it's of the same text at the same size, with
   * the same shared files: what someone did to those while it was gone counts, seen by the watcher
   * or not.
   */
  private async showAgain(id: string, looked: Promise<Map<string, string>>): Promise<boolean> {
    const gone = this.gone.get(id)
    const revision = this.revisions.get(id)
    if (!gone) return false
    const { cached, uses } = gone
    const page = await pageSignature(this.pagePath(id))
    if (!page || cached.text !== (await pageText(this.pagePath(id)))) return false
    const wide = thumbWidthOf(cached.width) > MID_THUMB_WIDTH
    const files = [this.path(id), this.smallPath(id), ...(wide ? [this.midPath(id)] : [])]
    if (!(await Promise.all(files.map((file) => access(file))).catch(() => null))) return false
    const names = await looked
    const frame = this.host.frame(id)
    if (this.disposed || !frame || this.revisions.get(id) !== revision) return false
    if (!this.madeAsNow(cached, frame, names)) return false
    this.gone.delete(id)
    this.due.delete(id)
    this.cache[id] = { ...cached, page }
    if (uses) this.uses.set(id, uses)
    this.captured.add(id)
    this.scheduleCacheWrite()
    // Hundreds can come back at once: told together.
    this.telling ??= setTimeout(() => {
      this.telling = null
      if (!this.disposed) this.host.changed(id)
    }, TELL_MS)
    return true
  }

  /** `names` as the shared files are now, looked at once for all that ask at the same time. */
  private assetsNow() {
    this.looking ??= yieldLoop().then(async () => {
      this.looking = null
      const names = new Map<string, string>()
      await boardAssetSignature(this.host.root, names)
      return names
    })
    return this.looking
  }

  /** `unfinished`: a page still waiting for a file will do too (`LateFiles`) */
  async screenshot(id: string, scale = 1, unfinished?: () => void): Promise<NativeImage> {
    if (this.disposed) throw new Error('Canvas closed')
    const job = this.queue.schedule(CAPTURE_PRIORITY.interactive, async (signal) => {
      const frame = this.host.frame(id)
      if (!frame) return null
      const url = this.host.url(id)
      const late = unfinished && { patient: false, unfinished }
      return this.renderer.render(frame, url, scale, signal, FRAME_MAX, late)
    })
    this.track(job)
    const image = await job.done
    if (!image) throw new Error(`Couldn’t render frame ${id}.`)
    return image
  }

  async pdf(id: string): Promise<Buffer> {
    if (this.disposed) throw new Error('Canvas closed')
    const job = this.queue.schedule(CAPTURE_PRIORITY.interactive, async (signal) => {
      const frame = this.host.frame(id)
      return frame ? this.renderer.pdf(frame, this.host.url(id), signal, FRAME_MAX) : null
    })
    this.track(job)
    const bytes = await job.done
    if (!bytes) throw new Error(`Couldn’t render frame ${id}.`)
    return bytes
  }

  /**
   * Part of a frame rendered sharper than its thumbnail holds, for the board zoomed in past it:
   * laid out exactly as the thumbnail is, so it lands on it pixel for pixel. Never saved; null
   * when the frame changed size since it was asked for, or its page hangs.
   */
  sharpen(request: SharpRequest): CaptureJob<Buffer | null> | null {
    if (this.disposed) return null
    const job = this.queue.schedule(CAPTURE_PRIORITY.interactive, async (signal) => {
      const frame = this.host.frame(request.id)
      if (!frame || this.disposed || signal.aborted || !isSharpRequest(request, frame)) return null
      const page = await pageSignature(this.pagePath(frame.id))
      if (!page || this.disposed || signal.aborted) return null
      const attempt = `${this.assets}\n${page}`
      if (this.hung.get(frame.id) === attempt) return null
      const scale = thumbScaleOf(frame.width)
      try {
        return await this.renderer.region(
          frame,
          this.host.url(frame.id),
          scale,
          request.rect,
          request.scale / scale,
          signal,
          THUMB_MAX_HEIGHT,
        )
      } catch (error) {
        if (!(error instanceof UnresponsiveFrameError)) throw error
        this.hung.set(frame.id, attempt)
        return null
      }
    })
    this.track(job)
    return job
  }

  private track(job: CaptureJob<unknown>) {
    this.jobs.add(job)
    // Do not create an unhandled rejection from a bookkeeping-only finally callback.
    void job.done.then(
      () => this.jobs.delete(job),
      () => this.jobs.delete(job),
    )
  }

  private async capture(id: string, signal: AbortSignal, request: ThumbnailRequest) {
    const frame = this.host.frame(id)
    if (!frame || this.disposed || signal.aborted) return
    const revision = this.revisions.get(id)
    const assets = this.assets
    const page = await pageSignature(this.pagePath(id))
    if (!page || this.disposed || signal.aborted) return
    request.page = page
    // A page that hung would hold the queue again for nothing; it's tried once it changes.
    const attempt = `${assets}\n${page}`
    if (this.hung.get(id) === attempt) return
    const text = await pageText(this.pagePath(id))
    const current = () =>
      !this.disposed &&
      !signal.aborted &&
      this.host.frame(id) !== null &&
      this.revisions.get(id) === revision &&
      this.assets === assets
    // Added to, never started over: a page can store a file and not ask for it the next time.
    const uses = this.uses.get(id) ?? new UsedAssets()
    this.uses.set(id, uses)
    const rendering = { id, uses }
    this.rendering.add(rendering)
    let image: NativeImage | null
    let whole = true
    try {
      image = await this.renderer.render(
        frame,
        this.host.url(id),
        thumbScaleOf(frame.width),
        signal,
        THUMB_MAX_HEIGHT,
        {
          patient: request.patient,
          unfinished: () => {
            whole = false
          },
        },
      )
    } catch (error) {
      if (error instanceof MissedPictureError) {
        if (!current() || this.missed.get(id) === attempt) return
        this.missed.set(id, attempt)
        void this.thumbnail(id)
        return
      }
      if (!(error instanceof UnresponsiveFrameError)) throw error
      this.hung.set(id, attempt)
      console.warn(`[gui] frame ${id} stopped responding while its thumbnail was made`)
      return
    } finally {
      this.rendering.delete(rendering)
    }
    if (!image || !current()) return
    if (page !== (await pageSignature(this.pagePath(id)))) {
      void this.thumbnail(id)
      return
    }
    const narrow = (source: NativeImage, width: number) =>
      source.getSize().width > width ? source.resize({ width, quality: 'good' }) : source
    await this.removing.get(id)
    if (!current()) return
    await mkdir(this.host.thumbs, { recursive: true })
    const suffix = `${randomBytes(6).toString('hex')}.tmp`
    const temp = `${this.path(id)}.${suffix}`
    const smallTemp = `${this.smallPath(id)}.${suffix}`
    const midTemp = `${this.midPath(id)}.${suffix}`
    const wide = image.getSize().width > MID_THUMB_WIDTH
    try {
      // Cascade downscales (full -> mid -> small) and yield between synchronous JPEG encodes
      // so a burst of captures doesn't stall main-process IPC.
      const thumbImg = narrow(image, THUMB_WIDTH)
      const thumbJpeg = thumbImg.toJPEG(THUMB_QUALITY)
      await yieldLoop()
      if (!current()) return
      const midImg = wide ? narrow(thumbImg, MID_THUMB_WIDTH) : null
      const midJpeg = midImg ? midImg.toJPEG(THUMB_QUALITY) : null
      if (midImg) {
        await yieldLoop()
        if (!current()) return
      }
      const smallImg = narrow(midImg ?? thumbImg, SMALL_THUMB_WIDTH)
      const smallJpeg = smallImg.toJPEG(THUMB_QUALITY)
      await Promise.all([
        writeFile(temp, thumbJpeg),
        writeFile(smallTemp, smallJpeg),
        midJpeg ? writeFile(midTemp, midJpeg) : null,
      ])
      if (!current()) return
      await replaceFile(smallTemp, this.smallPath(id))
      // A frame narrowed since keeps no middle copy it would never be shown.
      if (wide) await replaceFile(midTemp, this.midPath(id))
      else await rm(this.midPath(id), { force: true })
      await replaceFile(temp, this.path(id))
      if (!current()) return
      const names = UsedAssets.list(uses, this.kept)
      const again = !whole && this.missed.get(id) !== attempt
      this.due.delete(id)
      if (whole) this.missed.delete(id)
      else this.missed.set(id, attempt)
      this.cache[id] = {
        captureVersion: CAPTURE_VERSION,
        uses: names,
        assets: this.signature(names),
        // Without a file that was still on its way, it's of no page: made again on the next opening.
        page: whole ? page : '',
        text: whole ? (text ?? undefined) : undefined,
        lacking: whole || again ? undefined : attempt,
        width: frame.width,
        height: frame.height,
        thumbWidth: THUMB_WIDTH,
        smallWidth: SMALL_THUMB_WIDTH,
        midWidth: MID_THUMB_WIDTH,
        density: THUMB_DENSITY,
        bytes: thumbJpeg.length + smallJpeg.length + (midJpeg?.length ?? 0),
      }
      this.scheduleCacheWrite()
      this.captured.add(id)
      this.refreshing.delete(id)
      this.versions.set(id, (this.versions.get(id) ?? this.firstVersion) + 1)
      this.host.changed(id)
      if (again) void this.thumbnail(id, false, true)
    } catch (error) {
      const full = ['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')
      // A full disk: the pictures of frames that are gone make room for this one.
      const room = [...this.gone.keys()].filter((id) => !this.returning.has(id))
      if (!full || !room.length) throw error
      for (const id of room) this.gone.delete(id)
      await Promise.all(room.map((id) => this.deletePicture(id)))
      if (current()) void this.thumbnail(id)
    } finally {
      await Promise.all([temp, smallTemp, midTemp].map((file) => rm(file, { force: true }))).catch(
        () => undefined,
      )
    }
  }

  private scheduleCacheWrite() {
    this.cacheDirty = true
    // The last of them is written soon, and what was waiting with it.
    const busy = this.thumbnails.size > 1
    if (this.cacheTimer && busy) return
    if (this.cacheTimer) clearTimeout(this.cacheTimer)
    this.cacheTimer = setTimeout(
      () => {
        this.cacheTimer = null
        void this.flushCache()
      },
      busy ? CACHE_WRITE_BUSY_MS : CACHE_WRITE_DEBOUNCE_MS,
    )
  }

  private flushCache(): Promise<void> {
    if (this.cacheTimer) {
      clearTimeout(this.cacheTimer)
      this.cacheTimer = null
    }
    const run = this.cacheFlush.then(async () => {
      while (this.cacheDirty) {
        this.cacheDirty = false
        await mkdir(this.host.thumbs, { recursive: true })
        await writeFileAtomic(this.cachePath, JSON.stringify(this.cache))
      }
    })
    this.cacheFlush = run.catch(() => undefined)
    return run.catch((error: unknown) => {
      console.error('[gui] could not save thumbnail cache', error)
    })
  }

  dispose(): Promise<void> {
    if (this.completion) return this.completion
    this.disposed = true
    for (const job of this.jobs) job.cancel()
    this.renderer.dispose()
    // Nothing brings these back once it's closed. Quitting doesn't wait, so the largest go first;
    // what's left then goes as the canvas opens again (`sweep`).
    const left = [this.path, this.smallPath, this.midPath].flatMap((file) =>
      [...this.gone.keys()].map((id) => unlink(file.call(this, id)).catch(() => undefined)),
    )
    this.completion = Promise.allSettled([...this.jobs].map((job) => job.done))
      .then(() => this.flushCache())
      .then(() => Promise.all(left))
      .then(() => undefined)
    return this.completion
  }
}
