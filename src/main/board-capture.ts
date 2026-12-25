import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NativeImage } from 'electron'
import {
  type BoardFrameLayout,
  FRAME_MAX,
  FRAMES_DIR,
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
import { replaceFile, writeFileAtomic } from './atomic-file'
import { boardAssetSignature, isBoardAsset, pageSignature, UsedAssets } from './board-assets'
import {
  type BoardCaptureQueue,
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

export interface BoardCaptureRenderer {
  /**
   * The frame's page, its top `maxHeight` CSS pixels at most; null when it couldn't be
   * rendered, and UnresponsiveFrameError when the page hung and was stopped.
   */
  render(
    frame: BoardFrameLayout,
    url: string,
    scale: number,
    signal: AbortSignal,
    maxHeight: number,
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
  changed(id: string): void
}

/** Older captures could have been saved before images were decoded. */
const CAPTURE_VERSION = 2
/** Coalesce burst thumbnail metadata writes to one atomic flush per burst (and on dispose). */
const CACHE_WRITE_DEBOUNCE_MS = 250

const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

interface CachedThumbnail {
  captureVersion?: number
  /** Names of the shared files its page may have used; without them, it may have used any */
  uses?: string[]
  /** The signature of those files, or of all of them */
  assets: string
  page: string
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
}

interface ThumbnailRequest {
  job: CaptureJob<void>
  started: boolean
  /** The page it's rendering, once it knows */
  page: string | null
  /** Asked for again as it was already rendering that page: tried once more if it fails */
  again: boolean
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
  /** Frames rewritten by someone else (the agent) whose new thumbnail is being made */
  private refreshing = new Set<string>()
  /** Thumbnails being deleted, so a new capture of the same frame lands after */
  private removing = new Map<string, Promise<void>>()
  private revisions = new Map<string, number>()
  private thumbnails = new Map<string, ThumbnailRequest>()
  private jobs = new Set<CaptureJob<unknown>>()
  private visible = new Set<string>()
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

  /** The shared files as they are now: those with these names, or all of them. */
  private signature(uses: string[] | undefined) {
    if (!Array.isArray(uses)) return this.assets
    const files = uses.map((name) => this.names.get(name) ?? null)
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
    await this.sweep()
    if (this.disposed) return
    await Promise.all(
      this.host.frames().map(async (frame) => {
        const [page, thumb, small, mid] = await Promise.all([
          pageSignature(join(this.host.root, FRAMES_DIR, `${frame.id}.html`)),
          stat(this.path(frame.id)).catch(() => null),
          stat(this.smallPath(frame.id)).catch(() => null),
          thumbWidthOf(frame.width) > MID_THUMB_WIDTH
            ? stat(this.midPath(frame.id)).catch(() => null)
            : true,
        ])
        if (this.disposed) return
        if (thumb) this.captured.add(frame.id)
        const cached = this.cache[frame.id]
        if (
          !thumb ||
          !small ||
          !mid ||
          !page ||
          cached?.captureVersion !== CAPTURE_VERSION ||
          cached.assets !== this.signature(cached.uses) ||
          cached.page !== page ||
          cached.width !== frame.width ||
          cached.height !== frame.height ||
          cached.thumbWidth !== THUMB_WIDTH ||
          cached.smallWidth !== SMALL_THUMB_WIDTH ||
          cached.midWidth !== MID_THUMB_WIDTH ||
          cached.density !== THUMB_DENSITY
        )
          void this.thumbnail(frame.id)
      }),
    )
  }

  /** Thumbnails of frames no longer on the board (deleted while it was closed), and temp files. */
  private async sweep() {
    const frames = new Set(this.host.frames().map((frame) => frame.id))
    const files = await readdir(this.host.thumbs).catch(() => [] as string[])
    const owner = (file: string) => file.replace(/(\.small|\.mid)?\.jpg$/, '')
    await Promise.all(
      files
        .filter(
          (file) => file.endsWith('.tmp') || (file.endsWith('.jpg') && !frames.has(owner(file))),
        )
        .map((file) => rm(join(this.host.thumbs, file), { force: true }).catch(() => undefined)),
    )
  }

  prioritize(ids: readonly string[]) {
    this.visible = new Set(ids)
    for (const id of ids) this.thumbnails.get(id)?.job.promote(CAPTURE_PRIORITY.visible)
  }

  /** Coalesce waiting work, but invalidate an active render and queue its replacement. */
  thumbnail(id: string, interactive = false): Promise<void> {
    if (this.disposed || !this.host.frame(id)) return Promise.resolve()
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1)
    this.due.add(id)
    const priority = interactive
      ? CAPTURE_PRIORITY.interactive
      : this.visible.has(id)
        ? CAPTURE_PRIORITY.visible
        : CAPTURE_PRIORITY.background
    const existing = this.thumbnails.get(id)
    if (existing && !existing.started) {
      existing.job.promote(priority)
      return existing.job.done.catch(() => undefined).then(() => undefined)
    }
    const request: ThumbnailRequest = {
      started: false,
      page: null,
      again: false,
      job: this.queue.schedule(priority, async (signal) => {
        request.started = true
        await this.capture(id, signal, request)
      }),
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
    const page = await pageSignature(join(this.host.root, FRAMES_DIR, `${id}.html`))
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

  /** The frame left the board: its capture stops and its thumbnail is deleted. */
  forget(id: string): Promise<void> {
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1)
    this.thumbnails.get(id)?.job.cancel()
    this.thumbnails.delete(id)
    this.captured.delete(id)
    this.refreshing.delete(id)
    this.hung.delete(id)
    this.uses.delete(id)
    this.due.delete(id)
    delete this.cache[id]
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

  async screenshot(id: string, scale = 1): Promise<NativeImage> {
    if (this.disposed) throw new Error('Canvas closed')
    const job = this.queue.schedule(CAPTURE_PRIORITY.interactive, async (signal) => {
      const frame = this.host.frame(id)
      return frame ? this.renderer.render(frame, this.host.url(id), scale, signal, FRAME_MAX) : null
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
      const page = await pageSignature(join(this.host.root, FRAMES_DIR, `${frame.id}.html`))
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
    const page = await pageSignature(join(this.host.root, FRAMES_DIR, `${id}.html`))
    if (!page || this.disposed || signal.aborted) return
    request.page = page
    // A page that hung would hold the queue again for nothing; it's tried once it changes.
    const attempt = `${assets}\n${page}`
    if (this.hung.get(id) === attempt) return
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
    try {
      image = await this.renderer.render(
        frame,
        this.host.url(id),
        thumbScaleOf(frame.width),
        signal,
        THUMB_MAX_HEIGHT,
      )
    } catch (error) {
      if (!(error instanceof UnresponsiveFrameError)) throw error
      this.hung.set(id, attempt)
      console.warn(`[gui] frame ${id} stopped responding while its thumbnail was made`)
      return
    } finally {
      this.rendering.delete(rendering)
    }
    if (!image || !current()) return
    if (page !== (await pageSignature(join(this.host.root, FRAMES_DIR, `${id}.html`)))) {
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
      this.due.delete(id)
      this.cache[id] = {
        captureVersion: CAPTURE_VERSION,
        uses: names,
        assets: this.signature(names),
        page,
        width: frame.width,
        height: frame.height,
        thumbWidth: THUMB_WIDTH,
        smallWidth: SMALL_THUMB_WIDTH,
        midWidth: MID_THUMB_WIDTH,
        density: THUMB_DENSITY,
      }
      this.scheduleCacheWrite()
      this.captured.add(id)
      this.refreshing.delete(id)
      this.versions.set(id, (this.versions.get(id) ?? this.firstVersion) + 1)
      this.host.changed(id)
    } finally {
      await Promise.all([temp, smallTemp, midTemp].map((file) => rm(file, { force: true }))).catch(
        () => undefined,
      )
    }
  }

  private scheduleCacheWrite() {
    this.cacheDirty = true
    if (this.cacheTimer) return
    this.cacheTimer = setTimeout(() => {
      this.cacheTimer = null
      void this.flushCache()
    }, CACHE_WRITE_DEBOUNCE_MS)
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
    this.completion = Promise.allSettled([...this.jobs].map((job) => job.done))
      .then(() => this.flushCache())
      .then(() => undefined)
    return this.completion
  }
}
