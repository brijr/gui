import { app, systemPreferences, View, type WebContents, WebContentsView } from 'electron'
import {
  pagePoint,
  pageRectFrom,
  viewFromViewport,
  viewPointFrom,
  viewportFromView,
  viewportPointFrom,
  viewportRectFrom,
  viewportRectFromPage,
  viewportRectFromView,
  viewRectFrom,
  viewRectFromViewport,
} from '../shared/coords'
import { Events } from '../shared/ipc'
import { IS_MAC } from '../shared/platform'
import type { SketchStroke } from '../shared/sketch'
import {
  type GuideOverlay,
  type NoteFieldMode,
  noteFieldMode,
  type PickOverlayState,
  type Point,
  type Rect,
} from '../shared/types'
import type { PickVoice } from '../shared/voice'
import { glideMs } from './input-pace'
import type { HoverLabel, Inspector } from './inspector'
import { prefersReducedMotion } from './panel-flight'
import { guardAppContents, loadRenderer, PRELOAD } from './renderer'

/** How often what's outlined is measured again while nothing moves (animations, late layout). */
const IDLE_REFRESH_MS = 250
/** After the wheel, it's measured every frame for this long, so outlines follow the scroll. */
const SCROLL_FOLLOW_MS = 500
const FRAME_MS = 16
/** Labels kept for elements hovered recently; they're page data and cheap to ask again. */
const MAX_LABELS = 300
/**
 * The walkthrough's pointer gliding to each step's element: slow enough for the eye to follow.
 * A step lasts at least preview-tools.ts `readingTime` (900 ms), so it lands before the next.
 */
const STEP_GLIDE_MS = 650

/**
 * How soon a second click on the spot a click picked makes it a double-click (an edit of the
 * text there, which drops the pick): the Mac's own double-click interval, kept to a sensible
 * range. Unpackaged builds take GUI_E2E_DOUBLE_CLICK_MS over it, so an end-to-end test can make
 * it longer than any machine takes to read a pick (pick.spec).
 */
function doubleClickMs() {
  const forced = app.isPackaged ? 0 : Number(process.env.GUI_E2E_DOUBLE_CLICK_MS)
  if (forced > 0) return forced
  if (!IS_MAC) return 400
  const seconds = systemPreferences.getUserDefault('com.apple.mouse.doubleClickThreshold', 'double')
  return seconds > 0 ? Math.min(Math.max(seconds * 1000, 200), 800) : 400
}

/**
 * Something picked that the overlay outlines: an element by its node, or an area of the page
 * (`fixed`: of the viewport, for one still being read).
 */
export type Outlined =
  | { id: string; kind: 'element'; node: number; note?: string }
  | {
      id: string
      kind: 'region'
      area: Rect
      fixed?: boolean
      note?: string
      sketch?: SketchStroke[]
    }

/**
 * An outlined pick with its badge's number: its place in the whole selection, as the message
 * box numbers its marker, even when a pick before it has nothing to outline here (its element
 * gone after a reload, an area picked on the phone).
 */
export type NumberedOutline = Outlined & { number: number }

/**
 * Picking in the preview. A transparent view of Gui's own lies over the page while the user
 * picks and draws there (src/renderer/src/pick): the element under the pointer, what's been
 * picked, and a dragged-out area. Its pointer and wheel come here; the elements come from the
 * protocol (the inspector), never from the page. Coordinates from and to the overlay are its
 * own, the preview view's: the page's CSS pixels times `scale`.
 */
export class Picker {
  /** Its place among the window's views: empty until the overlay is first needed (`load`) */
  readonly view = new View()
  /** The overlay, filling `view` */
  overlay: WebContentsView | null = null
  /** The overlay's page was asked to load */
  private loaded = false
  private disposed = false
  private active = false
  private pointer: Point | null = null
  private outlined: NumberedOutline[] = []
  /** Last measured view rects for active picks, so resolved picks can flash in place after removal. */
  private lastMeasuredPicked: PickOverlayState['picked'] = []
  /** Recently measured picks kept briefly so post-wait `gui_resolve_picks` can still flash in place. */
  private readonly recentMeasuredPicked = new Map<string, PickOverlayState['picked'][number]>()
  /** Picks just resolved or delivered by an agent: shown briefly with a green check before clearing. */
  private resolvedPicks: NonNullable<PickOverlayState['resolved']> = []
  private resolvedTimer: NodeJS.Timeout | null = null
  private autoNote = false
  private feedbackListening = false
  /** The tab's chat takes a message: the field is a comment that Return sends there */
  private comments = false
  private notePrompt: { id: string; seq: number } | null = null
  private noteSeq = 0
  private editingNote = false
  private drawing = false
  private busy = false
  private refreshing = false
  /** Something changed while a refresh ran; it runs again when that one ends. */
  private dirty = false
  private timer: NodeJS.Timeout | null = null
  private followUntil = 0
  /** The element under the pointer, its label, and its parent node, kept while the pointer stays on it. */
  private hovered: { node: number; label: HoverLabel | null; parent?: number | null } | null = null
  private readonly labels = new Map<number, HoverLabel>()
  private readonly parents = new Map<number, number | null>()
  /** What the overlay was last sent, to skip sending the same again. */
  private lastSent: string | null = null
  private visible = false
  private shownMode: PickOverlayState['mode'] = 'idle'
  private viewBounds: Rect | null = null
  /**
   * Where the preview view's top-left is relative to the overlay's, in view pixels: zero at
   * fit (the overlay lies exactly over the preview); while zoomed in the preview is larger
   * than the overlay and panned, so page points shift by this before they're drawn here.
   */
  private viewOffset: Point = { x: 0, y: 0 }
  private fadeTimer: NodeJS.Timeout | null = null
  private run = 0
  /**
   * The agent's walkthrough (preview_point): an element and a caption, and its pointer in the
   * page's CSS pixels. Drawn over the page without the keyboard, and only while not picking.
   */
  private guided: {
    node: number | null
    caption: string | null
    cursor: Point | null
    /** Where the pointer is drawn: `cursor`, or the step's element; null while it isn't */
    shownAt: Point | null
    /** How long its last move takes */
    glide: number
    clicks: number
    key: GuideOverlay['key']
    step: number
    /** Fading out smoothly before hiding */
    leaving: boolean
  } | null = null
  /**
   * The agent's turn is using this page (a website): the walkthrough's overlay stays over it,
   * so the user's clicks don't reach the page, and a click there says why.
   */
  private held = false
  /** The page's bounds in the window, while picking or guiding */
  private area: Rect | null = null

  constructor(
    private readonly preview: WebContents,
    private readonly inspector: Inspector,
    private readonly scale: () => number,
    /** Esc while picking, before the overlay's page is there to hear it */
    private readonly onEarlyEscape: () => void = () => undefined,
  ) {
    this.view.setVisible(false)
  }

  /** The overlay's own contents, once it's there (`load`) */
  get contents(): WebContents | null {
    const wc = this.overlay?.webContents
    return wc && !wc.isDestroyed() ? wc : null
  }

  owns(wc: WebContents) {
    return wc === this.contents
  }

  get picking() {
    return this.active
  }

  get noteEditing() {
    return this.editingNote
  }

  get sketchDrawing() {
    return this.drawing
  }

  focus() {
    this.contents?.focus()
  }

  /**
   * Makes the overlay and loads its page, once. It costs a process of its own and most tabs never
   * use it, so it waits for the first pick or agent step, or for the pointer to come to Design
   * mode's button.
   */
  load() {
    if (this.loaded || this.disposed) return
    this.loaded = true
    this.overlay ??= this.createOverlay()
    loadRenderer(this.overlay.webContents, 'pick').catch((error) => {
      // The next use tries again.
      this.loaded = false
      console.error('[gui] failed to load the pick overlay', error)
    })
  }

  private createOverlay() {
    const overlay = new WebContentsView({
      webPreferences: {
        preload: PRELOAD,
        sandbox: true,
        contextIsolation: true,
        // It may load while someone types elsewhere (an agent's first step, the pointer passing
        // Design mode's button): only `focus` gives it the keyboard, also when it's asked for
        // before the page is there.
        focusOnNavigation: false,
      },
    })
    overlay.setBackgroundColor('#00000000')
    guardAppContents(overlay.webContents)
    // An overlay that loads (again) starts with fresh local UI state, and hasn't heard what it was
    // sent before; reset main's editing/prompt flags too.
    overlay.webContents.on('did-finish-load', () => {
      this.editingNote = false
      this.drawing = false
      this.notePrompt = null
      this.lastSent = null
      if (this.shown) this.schedule()
    })
    // Picking may start before its page is there, which hears Esc from then on.
    overlay.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.key !== 'Escape') return
      if (!this.active || !overlay.webContents.isLoading()) return
      event.preventDefault()
      this.onEarlyEscape()
    })
    const { width, height } = this.view.getBounds()
    overlay.setBounds({ x: 0, y: 0, width, height })
    this.view.addChildView(overlay)
    return overlay
  }

  setAutoNote(on: boolean) {
    if (this.autoNote === on) return
    this.autoNote = on
    this.schedule()
  }

  setFeedbackListening(on: boolean) {
    if (this.feedbackListening === on) return
    this.feedbackListening = on
    this.schedule()
  }

  setComments(on: boolean) {
    if (this.comments === on) return
    this.comments = on
    this.schedule()
  }

  /** What a pick's field is for, and so what Return does there, as the overlay draws it */
  get fieldMode(): NoteFieldMode {
    const { feedbackListening, comments: chat, autoNote } = this
    return noteFieldMode({ feedbackListening, chat, autoNote })
  }

  /**
   * What a pick's field shows of Voice mode's comment (main/voice.ts), sent as it changes: the
   * words and the level come often, and need nothing measured.
   */
  showVoice(voice: PickVoice | null) {
    this.contents?.send(Events.pickVoice, voice)
  }

  /**
   * Briefly displays a green check + fade-out animation over picks that were just resolved or
   * delivered while Design mode is active, using their last-measured overlay rectangles.
   */
  flashResolved(ids: readonly string[], note?: string) {
    if (!this.active || ids.length === 0) return
    const wanted = new Set(ids)
    const label = note?.trim().slice(0, 80) || undefined
    const byId = new Map<string, PickOverlayState['picked'][number]>()
    for (const item of this.lastMeasuredPicked) byId.set(item.id, item)
    const matched: NonNullable<PickOverlayState['resolved']> = []
    for (const id of wanted) {
      const item = byId.get(id) ?? this.recentMeasuredPicked.get(id)
      if (!item) continue
      matched.push({
        id: item.id,
        rect: item.rect,
        ...(label ? { note: label } : item.note ? { note: item.note } : {}),
      })
    }
    if (!matched.length) return
    if (this.resolvedTimer) clearTimeout(this.resolvedTimer)
    this.resolvedPicks = [
      ...this.resolvedPicks.filter((existing) => !wanted.has(existing.id)),
      ...matched,
    ]
    this.resolvedTimer = setTimeout(() => {
      this.resolvedTimer = null
      this.resolvedPicks = []
      if (this.active) this.schedule()
    }, 900)
    this.schedule()
  }

  requestNote(id: string) {
    if (!this.active) return
    this.notePrompt = { id, seq: ++this.noteSeq }
    this.editingNote = true
    this.focus()
    this.schedule()
  }

  setNoteEditing(editing: boolean) {
    this.editingNote = editing && this.active
    if (this.editingNote) this.focus()
  }

  setDrawing(drawing: boolean) {
    this.drawing = drawing && this.active
    if (this.drawing) this.focus()
  }

  get guiding() {
    return this.guided !== null
  }

  get holding() {
    return this.held
  }

  get hasCaption(): boolean {
    return Boolean(this.guided?.caption)
  }

  get hasGuideNode(): boolean {
    return this.guided?.node != null
  }

  /** Measured and drawn while picking or guiding. */
  private get shown() {
    return this.active || this.guided !== null
  }

  /**
   * Lays the overlay over the page and gives it the keyboard (Esc ends picking). `pointer` is
   * where the pointer already is over it, if it is.
   */
  start(bounds: Rect, pointer: Point | null, offset: Point = { x: 0, y: 0 }) {
    this.load()
    // Picking is the user's: the walkthrough steps aside.
    this.clearFade()
    this.guided = null
    this.active = true
    this.notePrompt = null
    this.editingNote = false
    this.drawing = false
    this.area = bounds
    this.viewOffset = offset
    this.run++
    this.pointer = pointer
    const wasVisible = this.visible
    this.send(
      {
        mode: 'pick',
        hover: null,
        picked: [],
        autoNote: this.autoNote,
        feedbackListening: this.feedbackListening,
        chat: this.comments,
        notePrompt: null,
        busy: this.busy,
        scale: this.scale(),
        run: this.run,
        doubleClickMs: doubleClickMs(),
      },
      !wasVisible,
    )
    this.applyBounds(bounds)
    this.setVisible(true)
    this.focus()
    this.schedule()
  }

  /** Ends picking. */
  stop() {
    this.active = false
    this.pointer = null
    this.hovered = null
    this.notePrompt = null
    this.editingNote = false
    this.drawing = false
    this.busy = false
    this.lastMeasuredPicked = []
    this.recentMeasuredPicked.clear()
    this.resolvedPicks = []
    if (this.resolvedTimer) clearTimeout(this.resolvedTimer)
    this.resolvedTimer = null
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.labels.clear()
    this.setVisible(false)
    this.send({
      mode: 'idle',
      hover: null,
      picked: [],
      busy: false,
      scale: this.scale(),
      run: this.run,
    })
  }

  /**
   * A step of the agent's walkthrough: points at `node` (null: none) with `caption`, over the
   * page at `bounds`. Leaves the keyboard where it is. Not while the user is picking.
   */
  guide(bounds: Rect, node: number | null, caption: string | null, offset: Point = { x: 0, y: 0 }) {
    if (this.active) return false
    this.load()
    this.clearFade()
    this.viewOffset = offset
    const previous = this.guided
    this.guided = {
      node,
      caption,
      // Each step's pointer goes to its element, until an input takes it elsewhere.
      cursor: null,
      shownAt: previous?.shownAt ?? null,
      glide: STEP_GLIDE_MS,
      clicks: previous?.clicks ?? 0,
      key: previous?.key ?? null,
      step: (previous?.step ?? 0) + 1,
      leaving: false,
    }
    // Defer bounds and visibility until `refresh()` sends `mode: 'guide'` so the overlay
    // never flashes idle/design-mode UI.
    this.area = bounds
    this.schedule()
    return true
  }

  /**
   * The agent's pointer glides to `at` (the page's CSS pixels) from where it is, over `ms` or
   * as long as the way takes (input-pace.ts); how long that is. It fades in there when it
   * wasn't showing.
   */
  guideCursor(at: Point, ms?: number) {
    const guided = this.guided
    if (!guided) return 0
    if (guided.leaving) {
      guided.leaving = false
      this.clearFade()
    }
    guided.glide = ms ?? glideMs(guided.shownAt, at)
    guided.cursor = at
    guided.shownAt = at
    this.schedule()
    return guided.glide
  }

  /**
   * Places the agent's pointer at `at` (page CSS pixels) immediately if it isn't shown yet,
   * or keeps it where it is if already shown (canceling any fade-out in progress).
   */
  guideShowAt(at: Point) {
    const guided = this.guided
    if (!guided) return
    const wasLeaving = guided.leaving
    if (wasLeaving) {
      guided.leaving = false
      this.clearFade()
    }
    if (guided.shownAt) {
      if (wasLeaving) this.schedule()
      return
    }
    guided.cursor = at
    guided.shownAt = at
    guided.glide = 0
    this.schedule()
  }

  /** The agent's pointer shows a key it pressed, where it is (if it's showing). */
  guideKey(label: string) {
    const guided = this.guided
    if (!guided) return
    if (guided.leaving) {
      guided.leaving = false
      this.clearFade()
    }
    guided.key = { label, presses: (guided.key?.presses ?? 0) + 1 }
    this.schedule()
  }

  /** The agent's pointer clicks where it is: its ring spreads as the real click lands. */
  guideClick() {
    const guided = this.guided
    if (!guided) return
    if (guided.leaving) {
      guided.leaving = false
      this.clearFade()
    }
    guided.clicks++
    this.schedule()
  }

  /** Measures outlines every frame for `ms` so any active guide outline follows agent scrolling. */
  followScroll(ms = SCROLL_FOLLOW_MS) {
    this.followUntil = Math.max(this.followUntil, Date.now() + ms)
    if (this.shown) this.schedule()
  }

  /** Whether the agent's turn holds the page (`held`); the caller keeps a guide shown meanwhile. */
  hold(held: boolean) {
    if (this.held === held) return
    this.held = held
    this.schedule()
  }

  /** Fades the guide out smoothly over `ms` before hiding it; ends at once with reduced motion. */
  fadeOutGuide(ms = 160) {
    if (!this.guided) return
    if (prefersReducedMotion() || this.active || ms <= 0) {
      this.endGuide()
      return
    }
    this.guided.leaving = true
    this.clearFade()
    this.schedule()
    this.fadeTimer = setTimeout(() => {
      this.fadeTimer = null
      this.endGuide()
    }, ms)
  }

  endGuide() {
    this.clearFade()
    if (!this.guided) return
    this.guided = null
    if (this.active) return this.schedule()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.setVisible(false)
    this.send({
      mode: 'idle',
      hover: null,
      picked: [],
      busy: false,
      scale: this.scale(),
      run: this.run,
    })
  }

  /** The page moved or resized under the overlay, or the camera panned or zoomed it. */
  setBounds(bounds: Rect, offset: Point = { x: 0, y: 0 }) {
    if (!this.shown) return
    this.area = bounds
    this.viewOffset = offset
    // Wait for the first `mode: 'guide'` send before expanding the view over the preview.
    if (this.active || (this.visible && this.shownMode === 'guide')) this.applyBounds(bounds)
    this.schedule()
  }

  /** What's picked so far, outlined while picking. */
  setOutlined(outlined: NumberedOutline[]) {
    this.outlined = outlined
    if (this.notePrompt && !outlined.some((each) => each.id === this.notePrompt?.id)) {
      this.notePrompt = null
      this.editingNote = false
    }
    this.schedule()
  }

  /** A pick is being read: clicks wait for it, and the overlay says so. */
  setBusy(busy: boolean) {
    this.busy = busy
    this.schedule()
  }

  hover(at: Point | null) {
    this.pointer = at
    if (!at) this.hovered = null
    this.schedule()
  }

  /** The element at `at`, in the overlay's coordinates, to pick. */
  nodeAt(at: Point) {
    return this.inspector.nodeAt(this.toPage(at))
  }

  /** The overlay's point `at` as the viewport's, in CSS pixels. */
  toPagePoint(at: Point): Point {
    return this.toPage(at)
  }

  /** The overlay's `rect` as the viewport's, in CSS pixels. */
  toPageRect(rect: Rect): Rect {
    const view = viewRectFrom({
      x: rect.x - this.viewOffset.x,
      y: rect.y - this.viewOffset.y,
      width: rect.width,
      height: rect.height,
    })
    const page = viewportRectFromView(view, this.scale())
    return { x: page.x, y: page.y, width: page.width, height: page.height }
  }

  /**
   * Scrolls the page under the overlay as the wheel would have. Trackpads send precise,
   * pixel deltas; the page gets them as such, so it scrolls as smoothly as it would directly.
   */
  wheel(at: Point, deltaX: number, deltaY: number) {
    // Chromium's wheel deltas point the way the content moves, the DOM's the way it scrolls.
    this.preview.sendInputEvent({
      type: 'mouseWheel',
      x: Math.round(at.x - this.viewOffset.x),
      y: Math.round(at.y - this.viewOffset.y),
      deltaX: -deltaX,
      deltaY: -deltaY,
      hasPreciseScrollingDeltas: true,
      canScroll: true,
    })
    this.pointer = at
    this.followUntil = Math.max(this.followUntil, Date.now() + SCROLL_FOLLOW_MS)
    this.schedule()
  }

  dispose() {
    // A walkthrough click timed before the page went away finds nothing to show.
    this.clearFade()
    this.guided = null
    this.stop()
    this.disposed = true
    this.contents?.close()
  }

  private toPage(at: Point): Point {
    const point = viewportFromView(
      viewPointFrom({ x: at.x - this.viewOffset.x, y: at.y - this.viewOffset.y }),
      this.scale(),
    )
    return { x: point.x, y: point.y }
  }

  private toView(rect: Rect): Rect {
    const view = viewRectFromViewport(viewportRectFrom(rect), this.scale())
    return {
      x: view.x + this.viewOffset.x,
      y: view.y + this.viewOffset.y,
      width: view.width,
      height: view.height,
    }
  }

  /** Measures again soon: now, unless a measure is running (then right after it). */
  private schedule() {
    if (!this.shown) return
    if (this.refreshing) {
      this.dirty = true
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.refresh(), 0)
  }

  private async refresh() {
    this.timer = null
    if (!this.shown) return
    this.refreshing = true
    this.dirty = false
    try {
      if (this.active) {
        const [hover, picked] = await Promise.all([this.measureHover(), this.measureOutlined()])
        this.lastMeasuredPicked = picked
        for (const item of picked) {
          this.recentMeasuredPicked.delete(item.id)
          this.recentMeasuredPicked.set(item.id, item)
        }
        while (this.recentMeasuredPicked.size > 50) {
          const oldest = this.recentMeasuredPicked.keys().next().value
          if (oldest === undefined) break
          this.recentMeasuredPicked.delete(oldest)
        }
        if (this.active) {
          const wasVisible = this.visible
          this.send(
            {
              mode: 'pick',
              hover,
              picked,
              ...(this.resolvedPicks.length ? { resolved: this.resolvedPicks } : {}),
              autoNote: this.autoNote,
              feedbackListening: this.feedbackListening,
              chat: this.comments,
              notePrompt: this.notePrompt,
              busy: this.busy,
              scale: this.scale(),
              run: this.run,
              doubleClickMs: doubleClickMs(),
            },
            !wasVisible,
          )
          if (this.area && (!wasVisible || !sameRect(this.viewBounds, this.area)))
            this.applyBounds(this.area)
          if (!wasVisible) this.setVisible(true)
        }
      } else {
        const guide = await this.measureGuide()
        if (guide && this.guided) {
          const wasVisible = this.visible
          const wasMode = this.shownMode
          this.send(
            {
              mode: 'guide',
              hover: null,
              picked: [],
              busy: false,
              scale: this.scale(),
              run: this.run,
              guide,
            },
            !wasVisible,
          )
          if (
            this.area &&
            (!wasVisible || wasMode !== 'guide' || !sameRect(this.viewBounds, this.area))
          )
            this.applyBounds(this.area)
          if (!wasVisible) this.setVisible(true)
        }
      }
    } catch {
      // The page is navigating or gone; the next refresh tries again.
    } finally {
      this.refreshing = false
    }
    if (!this.shown) return
    const following = Date.now() < this.followUntil
    const delay = this.dirty ? 0 : following ? FRAME_MS : IDLE_REFRESH_MS
    this.timer = setTimeout(() => void this.refresh(), delay)
  }

  private async measureHover(): Promise<PickOverlayState['hover']> {
    const pointer = this.pointer
    if (!pointer) return null
    const node = await this.inspector.nodeAt(this.toPage(pointer))
    if (node === null) {
      this.hovered = null
      return null
    }
    const cachedParent = this.hovered?.node === node ? this.hovered.parent : this.parents.get(node)
    const [box, parentBox] = await Promise.all([
      this.inspector.box(node),
      typeof cachedParent === 'number' ? this.inspector.box(cachedParent) : Promise.resolve(null),
    ])
    if (!box) return null
    if (this.hovered?.node !== node) {
      const label = this.labels.get(node) ?? null
      const parent = this.parents.has(node) ? (this.parents.get(node) ?? null) : undefined
      this.hovered = { node, label, parent }
      if (label === null || parent === undefined) void this.fetchHoverMeta(node)
    }
    return {
      rect: this.toView(box),
      parentRect: parentBox ? this.toView(parentBox) : null,
      name: this.hovered.label?.tag ?? '',
      component: this.hovered.label?.component ?? null,
      size: `${Math.round(box.width)} × ${Math.round(box.height)}`,
    }
  }

  /** Labels and parent nodes arrive after the outline, so the outline never waits on page JavaScript. */
  private async fetchHoverMeta(node: number) {
    const [label, parent] = await Promise.all([
      this.labels.has(node)
        ? Promise.resolve(this.labels.get(node) ?? null)
        : this.inspector.label(node).catch(() => null),
      this.parents.has(node)
        ? Promise.resolve(this.parents.get(node) ?? null)
        : this.inspector.parentOf(node).catch(() => null),
    ])
    if (label !== null) {
      if (this.labels.size >= MAX_LABELS) this.labels.clear()
      this.labels.set(node, label)
    }
    if (this.parents.size >= MAX_LABELS) this.parents.clear()
    this.parents.set(node, parent)
    if (this.hovered?.node === node) {
      if (label !== null) this.hovered.label = label
      this.hovered.parent = parent
      this.schedule()
    }
  }

  private async measureGuide(): Promise<GuideOverlay | null> {
    const guided = this.guided
    if (!guided) return null
    const box = guided.node === null ? null : await this.inspector.box(guided.node)
    const scale = this.scale()
    const shown = guided.cursor && viewFromViewport(viewportPointFrom(guided.cursor), scale)
    const cursor = shown && {
      x: shown.x + this.viewOffset.x,
      y: shown.y + this.viewOffset.y,
    }
    // The next move glides from here (the overlay draws a step's pointer at its element's centre).
    if (this.guided === guided)
      guided.shownAt =
        guided.cursor ?? (box && { x: box.x + box.width / 2, y: box.y + box.height / 2 })
    return {
      rect: box && this.toView(box),
      // Once its element is gone (navigation, hot reload), the caption no longer points at it.
      caption: guided.node !== null && !box ? null : guided.caption,
      cursor,
      glide: guided.glide,
      clicks: guided.clicks,
      key: guided.key,
      step: guided.step,
      held: this.held,
      leaving: guided.leaving,
    }
  }

  private async measureOutlined(): Promise<PickOverlayState['picked']> {
    if (this.outlined.length === 0) return []
    const regions = this.outlined.some((picked) => picked.kind === 'region' && !picked.fixed)
    const scroll = regions ? await this.inspector.scroll() : { x: 0, y: 0 }
    const boxes = await Promise.all(
      this.outlined.map(async (picked) => {
        if (picked.kind === 'region') {
          const { area } = picked
          if (picked.fixed) return area
          const viewport = viewportRectFromPage(pageRectFrom(area), pagePoint(scroll.x, scroll.y))
          return { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height }
        }
        return this.inspector.box(picked.node)
      }),
    )
    return this.outlined.flatMap((picked, i) => {
      const box = boxes[i]
      if (!box) return []
      return [
        {
          id: picked.id,
          kind: picked.kind,
          number: picked.number,
          rect: this.toView(box),
          ...(picked.note ? { note: picked.note } : {}),
          ...(picked.kind === 'region' && picked.sketch?.length ? { sketch: picked.sketch } : {}),
        },
      ]
    })
  }

  private setVisible(visible: boolean) {
    this.visible = visible
    this.view.setVisible(visible)
  }

  private applyBounds(bounds: Rect) {
    this.viewBounds = bounds
    this.view.setBounds(bounds)
    this.overlay?.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height })
  }

  private clearFade() {
    if (this.fadeTimer) clearTimeout(this.fadeTimer)
    this.fadeTimer = null
  }

  private send(state: PickOverlayState, force = false) {
    const { contents } = this
    if (!contents) return
    // The same picture again draws nothing new; most idle refreshes are that.
    const json = JSON.stringify(state)
    if (!force && json === this.lastSent) return
    this.lastSent = json
    this.shownMode = state.mode
    contents.send(Events.pickState, state)
  }
}

function sameRect(a: Rect | null, b: Rect) {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}
