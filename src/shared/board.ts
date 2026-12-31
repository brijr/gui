/**
 * A canvas: a freeform board of HTML frames the user and their agent build on, kept in a
 * folder Gui manages (main/board.ts). This is its manifest, `canvas.json`, and the rules for
 * reading it and placing frames on it, without anything platform-specific.
 */

import { clampZoom } from './camera'

/** The manifest's own name in a canvas's folder. */
export const BOARD_MANIFEST = 'canvas.json'
/** Where a canvas's frames are, one single-file HTML page each: `frames/<id>.html`. */
export const FRAMES_DIR = 'frames'
/** Where main saved a chat's attached image on a canvas: a plain file in assets/. */
export const SAVED_ASSET = /^assets\/[a-z0-9_-]+\.(jpg|png)$/
/**
 * The most frames a canvas holds. Nothing slows at this many (docs/webgl-board/README.md has the
 * numbers); at 1,000, zooming and dragging all of it no longer keep up with a 120 Hz screen.
 */
export const MAX_FRAMES = 500

let frameCap = MAX_FRAMES
/** The most frames a canvas holds in this process: MAX_FRAMES, unless a development run raised it. */
export const frameLimit = () => frameCap
/**
 * Development only (`GUI_DEV_MAX_FRAMES`, main/dev-flags.ts): lets an unpackaged build open a
 * canvas larger than MAX_FRAMES, to try the board at that size.
 */
export function setFrameLimitForDevelopment(frames: number) {
  if (Number.isInteger(frames) && frames > 0) frameCap = frames
}
/** The room left between frames placed side by side, in board pixels. */
export const FRAME_GAP = 80
/** A frame's smallest and largest edge, in CSS pixels. */
export const FRAME_MIN = 120
export const FRAME_MAX = 4000

/**
 * A thumbnail's widest, in pixels: a desktop frame at twice its width, so it stays sharp on a
 * Retina screen up to 100% before any sharp tile (renderer/src/board/sharp.ts) is needed.
 */
export const THUMB_WIDTH = 2880
/** The most device pixels a thumbnail has per CSS pixel: a Retina screen's. */
export const THUMB_DENSITY = 2

/**
 * How many device pixels a frame `frameWidth` wide is captured at per CSS pixel: twice, when
 * that fits in THUMB_WIDTH; once for a wider frame (narrowed to THUMB_WIDTH, `thumbWidthOf`).
 * Two scales, so the capture workers are two.
 */
export const thumbScaleOf = (frameWidth: number) =>
  frameWidth * THUMB_DENSITY <= THUMB_WIDTH ? THUMB_DENSITY : 1

/** A frame's thumbnail's width, in pixels: as captured (`thumbScaleOf`), THUMB_WIDTH at most. */
export function thumbWidthOf(frameWidth: number) {
  return Math.min(THUMB_WIDTH, Math.round(frameWidth * thumbScaleOf(frameWidth)))
}
/**
 * The board's zoomed-out thumbnails are this wide, in pixels: a full one decoded for a frame
 * a hundred pixels wide on screen costs its memory many times over.
 */
export const SMALL_THUMB_WIDTH = 360
/**
 * A thumbnail wider than this has a copy this wide as well, for the board at middle zooms:
 * a frame drawn a few hundred pixels wide decodes it, not one with four times the pixels.
 */
export const MID_THUMB_WIDTH = 1440
/** How much of a tall frame its thumbnail shows; screenshots and exports show all of it. */
export const THUMB_MAX_HEIGHT = 3000

/**
 * Zoomed in past what a frame's thumbnail holds, the board asks for the part of the frame in
 * view again, rendered at the zoom (renderer/src/board/sharp.ts): `rect` in the frame page's
 * own CSS pixels, `scale` device pixels for each. It's drawn over the thumbnail, never saved.
 */
export interface SharpRequest {
  id: string
  rect: { x: number; y: number; width: number; height: number }
  scale: number
}
/** The most device pixels a sharp render has per CSS pixel: twice a Retina screen's, at 200%. */
export const SHARP_MAX_SCALE = 4
/** A sharp render's widest or tallest, in device pixels: within every GPU's texture limit. */
export const SHARP_MAX_EDGE = 8192
/** A sharp render's most pixels: a 6K display's worth, with room. */
export const SHARP_MAX_PIXELS = 24_000_000

/**
 * Whether a sharp request (from the board, over IPC) fits a frame `width` × `height`: whole
 * CSS pixels within what its thumbnail covers, at a scale and size the limits allow.
 */
export function isSharpRequest(value: unknown, frame: { width: number; height: number } | null) {
  if (!value || typeof value !== 'object' || !frame) return false
  const { id, rect, scale } = value as Record<string, unknown>
  if (!isFrameId(id) || !finite(scale) || scale <= 0 || scale > SHARP_MAX_SCALE) return false
  if (!rect || typeof rect !== 'object') return false
  const { x, y, width, height } = rect as Record<string, unknown>
  const whole = [x, y, width, height].every((n) => Number.isInteger(n))
  if (!whole) return false
  const [left, top, w, h] = [x, y, width, height] as number[]
  return (
    left >= 0 &&
    top >= 0 &&
    w >= 1 &&
    h >= 1 &&
    left + w <= frame.width &&
    top + h <= Math.min(frame.height, THUMB_MAX_HEIGHT) &&
    w * scale <= SHARP_MAX_EDGE &&
    h * scale <= SHARP_MAX_EDGE &&
    w * h * scale * scale <= SHARP_MAX_PIXELS
  )
}

/** The sizes a new frame can start at. */
export const FRAME_PRESETS = [
  { id: 'desktop', name: 'Desktop', width: 1440, height: 900 },
  { id: 'tablet', name: 'Tablet', width: 820, height: 1180 },
  { id: 'mobile', name: 'Mobile', width: 390, height: 844 },
] as const

export type FramePreset = (typeof FRAME_PRESETS)[number]['id']

export function isFramePreset(value: unknown): value is FramePreset {
  return FRAME_PRESETS.some((preset) => preset.id === value)
}

export interface BoardFrameLayout {
  /** Its file's name without `.html`, which never changes once made */
  id: string
  name: string
  x: number
  y: number
  width: number
  height: number
}

/**
 * A named area of the board holding some frames, like a section in Figma. It's sized to its
 * frames (`sectionBounds`), so it moves and grows with them; a section always has a frame.
 */
export interface BoardSection {
  id: string
  name: string
  /** Its frames' ids; a frame is in one section at most */
  frames: string[]
}

/** The room around a section's frames, in board pixels; more above, for its name. */
export const SECTION_PAD = 64
export const SECTION_TOP = 112

export interface BoardCamera {
  /** The board point at the view's top-left corner */
  x: number
  y: number
  zoom: number
}

export interface BoardManifest {
  version: 1
  name: string
  createdAt: number
  frames: BoardFrameLayout[]
  sections: BoardSection[]
  camera: BoardCamera | null
  /**
   * Written by a Gui that holds more than 60 frames, on a canvas that has had that many. An older
   * one drops it as it saves, which tells that it left frames out (`LayoutMemory`).
   */
  large?: true
}

export { clampZoom, ZOOM_MAX, ZOOM_MIN } from './camera'

/**
 * How far out a canvas goes to show all of itself, where ZOOM_MIN shows only part of it: a
 * desktop frame is some 14 pixels wide there, still one to find and click.
 */
export const BOARD_ZOOM_MIN = 0.01

/** A canvas's id: its folder's name in Gui's data, or the one Gui gave a folder of the user's */
const BOARD_ID = /^[a-z0-9]{12}$/

export function isBoardId(value: unknown): value is string {
  return typeof value === 'string' && BOARD_ID.test(value)
}

/**
 * The host of a canvas's thumbnail addresses: its id, but for one that's a number (1 in 281 of
 * Gui's are digits alone). Browsers take such a host for an IPv4 address, and refuse it or go to
 * another, so it gets a prefix that no id can have.
 */
export const thumbsHost = (id: string) => (/^(?:\d+|0x[\da-f]*)$/.test(id) ? `c-${id}` : id)

/** The id of the canvas whose `thumbsHost` this is */
export const idOfThumbsHost = (host: string) => host.replace(/^c-/, '')

const FRAME_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

export function isFrameId(value: unknown): value is string {
  return typeof value === 'string' && FRAME_ID.test(value)
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

export const clampEdge = (value: number) =>
  Math.round(Math.min(FRAME_MAX, Math.max(FRAME_MIN, value)))

/** A name for a frame or canvas: one line, trimmed, cut short; null when nothing's left. */
export function cleanName(value: unknown, max = 80): string | null {
  if (typeof value !== 'string') return null
  const name = value.replace(/\s+/g, ' ').trim().slice(0, max).trimEnd()
  return name || null
}

/**
 * Whether a manifest someone else wrote can be taken as the board: JSON with a list of
 * frames. Anything less (a half-written file, a bad hand edit) is a mistake to repair, not a
 * board with nothing on it.
 */
export function isReadableManifest(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text)
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).frames)
    )
  } catch {
    return false
  }
}

/**
 * Whether a folder's `canvas.json` makes it a canvas: one of Gui's manifests (version 1, a
 * list of frames), not some other file of that name in a project.
 */
export function isCanvasManifest(text: string | null): boolean {
  if (text === null || !isReadableManifest(text)) return false
  return (JSON.parse(text) as Record<string, unknown>).version === 1
}

/** Where a board was looking, as saved; null for anything that isn't one. */
export function parseCamera(value: unknown): BoardCamera | null {
  if (!value || typeof value !== 'object') return null
  const camera = value as Record<string, unknown>
  return finite(camera.x) && finite(camera.y) && finite(camera.zoom)
    ? { x: camera.x, y: camera.y, zoom: clampZoom(camera.zoom, BOARD_ZOOM_MIN) }
    : null
}

/**
 * Reads a manifest as written by Gui, or by hand, or half-written: anything malformed in it
 * is dropped or repaired rather than failing the whole canvas.
 */
export function parseManifest(text: string | null, fallbackName: string): BoardManifest {
  let raw: Record<string, unknown> = {}
  try {
    const parsed: unknown = text ? JSON.parse(text) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      raw = parsed as Record<string, unknown>
  } catch {
    // A corrupt manifest leaves the frames' files, which `syncFrames` puts back on the board.
  }
  const seen = new Set<string>()
  const frames: BoardFrameLayout[] = []
  for (const value of Array.isArray(raw.frames) ? raw.frames : []) {
    if (!value || typeof value !== 'object') continue
    const frame = value as Record<string, unknown>
    if (!isFrameId(frame.id) || seen.has(frame.id)) continue
    seen.add(frame.id)
    frames.push({
      id: frame.id,
      name: cleanName(frame.name) ?? frame.id,
      x: finite(frame.x) ? Math.round(frame.x) : 0,
      y: finite(frame.y) ? Math.round(frame.y) : 0,
      width: clampEdge(finite(frame.width) ? frame.width : 1440),
      height: clampEdge(finite(frame.height) ? frame.height : 900),
    })
    if (frames.length >= frameCap) break
  }
  const sections: BoardSection[] = []
  for (const value of Array.isArray(raw.sections) ? raw.sections : []) {
    if (!value || typeof value !== 'object') continue
    const section = value as Record<string, unknown>
    if (!isFrameId(section.id) || !Array.isArray(section.frames)) continue
    sections.push({
      id: section.id,
      name: cleanName(section.name) ?? section.id,
      frames: section.frames.filter(isFrameId),
    })
  }
  return {
    version: 1,
    name: cleanName(raw.name) ?? fallbackName,
    createdAt: finite(raw.createdAt) ? raw.createdAt : Date.now(),
    frames,
    sections: cleanSections(sections, frames),
    camera: parseCamera(raw.camera),
    ...(raw.large === true ? { large: true } : {}),
  }
}

interface Box {
  x: number
  y: number
  width: number
  height: number
}

export const overlaps = (a: Box, b: Box, gap: number) =>
  a.x < b.x + b.width + gap &&
  b.x < a.x + a.width + gap &&
  a.y < b.y + b.height + gap &&
  b.y < a.y + a.height + gap

/** How many frames stand in one row before new ones, placed by Gui, go in a row under them all. */
export const ROW_FRAMES = 60
/** As wide as such a row gets, in board pixels: ROW_FRAMES desktop frames. */
const ROW_WIDTH = ROW_FRAMES * (1440 + FRAME_GAP)

/**
 * Where a new frame of `size` goes: right of `after` (the frames it follows, such as the
 * ones selected) at their top, or right of everything; moved further right past any frame
 * it would overlap, so frames never land on each other. On a board of many, a row that got
 * long goes on in one under everything, so the board can still be seen whole.
 */
export function placeFrame(
  frames: readonly Box[],
  size: { width: number; height: number },
  after: readonly Box[] = [],
): { x: number; y: number } {
  const all = boardBounds(frames)
  if (!all) return { x: 0, y: 0 }
  /** Right of `anchor`, and whether that makes a longer row of it than there's meant to be */
  const beside = (anchor: readonly Box[]) => {
    const area = boardBounds(anchor) ?? all
    const spot = { x: area.x + area.width + FRAME_GAP, y: area.y, ...size }
    // Left to right, each frame in the way moves it past itself: none before it is ever again.
    const inRow = frames
      .filter((frame) => overlaps({ ...spot, x: frame.x }, frame, FRAME_GAP - 1))
      .sort((a, b) => a.x - b.x)
    for (const frame of inRow)
      if (overlaps(spot, frame, FRAME_GAP - 1)) spot.x = frame.x + frame.width + FRAME_GAP
    return { at: { x: spot.x, y: spot.y }, long: spot.x + size.width - area.x > ROW_WIDTH }
  }
  const spot = beside(after.length ? after : frames)
  if (frames.length < ROW_FRAMES || !spot.long) return spot.at
  // The lowest row, which may be one begun this way.
  let lowest = Number.NEGATIVE_INFINITY
  for (const frame of frames) lowest = Math.max(lowest, frame.y)
  const next = beside(frames.filter((frame) => frame.y === lowest))
  return next.long ? { x: all.x, y: all.y + all.height + FRAME_GAP } : next.at
}

/** A section's area around `frames`, its members: with room above them for its name. */
function sectionArea(frames: readonly Box[]): Box | null {
  const area = boardBounds(frames)
  if (!area) return null
  return {
    x: area.x - SECTION_PAD,
    y: area.y - SECTION_TOP,
    width: area.width + SECTION_PAD * 2,
    height: area.height + SECTION_TOP + SECTION_PAD,
  }
}

/**
 * Where a new frame joining a section goes: right of `after` when that spot is free, or else in
 * a new row below the section's frames (`members`), from its left edge. It never lands on a
 * frame, and the section grown to hold it never reaches into another (`others`, their areas).
 * Null when no such spot is near: the frame then goes outside the section (`placeFrame`).
 */
export function placeInSection(
  frames: readonly Box[],
  others: readonly Box[],
  members: readonly Box[],
  size: { width: number; height: number },
  after: readonly Box[],
): { x: number; y: number } | null {
  const area = boardBounds(members)
  const fits = (spot: Box) => {
    const grown = sectionArea(area ? [area, spot] : [spot])
    return !!grown && !others.some((area) => overlaps(grown, area, 0))
  }
  const hit = (spot: Box) => frames.find((frame) => overlaps(spot, frame, FRAME_GAP - 1))
  const anchor = after.length ? after : members
  if (anchor.length) {
    const beside = {
      x: Math.max(...anchor.map((frame) => frame.x + frame.width)) + FRAME_GAP,
      y: Math.min(...anchor.map((frame) => frame.y)),
      ...size,
    }
    if (!hit(beside) && fits(beside)) return { x: beside.x, y: beside.y }
  }
  if (!area) return null
  const left = area.x
  let top = area.y + area.height + FRAME_GAP
  // Rows only go down and each moves past a frame, so this ends after one row per frame.
  for (let row = 0; row <= frames.length; row++) {
    const spot = { x: left, y: top, ...size }
    let lowest = -Infinity
    // Along the row, past each frame in the way, while the section grown to there is clear.
    for (let i = 0; i <= frames.length; i++) {
      if (!fits(spot)) break
      const blocking = hit(spot)
      if (!blocking) return { x: spot.x, y: spot.y }
      lowest = Math.max(lowest, blocking.y + blocking.height)
      spot.x = blocking.x + blocking.width + FRAME_GAP
    }
    // Even the row's start reaches another section: any row further down would too.
    if (lowest === -Infinity) return null
    top = lowest + FRAME_GAP
  }
  return null
}

/** A frame id from a name: lowercase words joined by dashes, unique among `taken`. */
export function frameId(name: string, taken: ReadonlySet<string>): string {
  const base =
    name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'frame'
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`
    if (!taken.has(id)) return id
  }
}

/**
 * Sections as they can be: only frames on the board, each in one section at most (the first
 * that has it), no two sections with one id, and none left empty.
 */
export function cleanSections(
  sections: readonly BoardSection[],
  frames: readonly { id: string }[],
): BoardSection[] {
  const onBoard = new Set(frames.map((frame) => frame.id))
  const placed = new Set<string>()
  const ids = new Set<string>()
  const clean: BoardSection[] = []
  for (const section of sections) {
    if (ids.has(section.id)) continue
    const members = section.frames.filter((id) => onBoard.has(id) && !placed.has(id))
    if (!members.length) continue
    for (const id of members) placed.add(id)
    ids.add(section.id)
    clean.push(members.length === section.frames.length ? section : { ...section, frames: members })
  }
  return clean
}

const indexes = new WeakMap<readonly { id: string }[], ReadonlyMap<string, unknown>>()

/**
 * A list of frames by id. Kept as long as the list is, which is never changed in place: a board's
 * frames are looked up many times between two changes, and there can be hundreds.
 */
export function byId<T extends { id: string }>(frames: readonly T[]): ReadonlyMap<string, T> {
  let index = indexes.get(frames) as ReadonlyMap<string, T> | undefined
  if (!index) {
    index = new Map(frames.map((frame) => [frame.id, frame]))
    indexes.set(frames, index)
  }
  return index
}

/** The area a section covers: around its frames, with room above them for its name. */
export function sectionBounds(
  section: BoardSection,
  frames: readonly (Box & { id: string })[],
): Box | null {
  const on = byId(frames)
  return sectionArea(section.frames.flatMap((id) => on.get(id) ?? []))
}

/** Which section each frame is in, by the frame's id; none for a frame in none. */
export function sectionsByFrame(
  sections: readonly BoardSection[],
): ReadonlyMap<string, BoardSection> {
  const homes = new Map<string, BoardSection>()
  for (const section of sections)
    for (const id of section.frames) if (!homes.has(id)) homes.set(id, section)
  return homes
}

/** A section id from its name, unique among `taken` (sections' ids are their own). */
export const sectionId = (name: string, taken: ReadonlySet<string>) => frameId(name, taken)

const contains = (box: Box, point: { x: number; y: number }) =>
  point.x >= box.x &&
  point.x <= box.x + box.width &&
  point.y >= box.y &&
  point.y <= box.y + box.height

/**
 * Sections after the user dropped `moved` frames (already at their new places in `frames`;
 * `before` is where they were), as in Figma: a frame dropped on another section joins it,
 * and one dragged out of its own (as it was before the drag) leaves it. A section whose
 * frames all moved together just moved, and keeps them.
 */
export function regroupSections(
  sections: readonly BoardSection[],
  frames: readonly (Box & { id: string })[],
  moved: readonly string[],
  before: readonly (Box & { id: string })[],
): BoardSection[] {
  const dragged = new Set(moved)
  const whole = new Set(
    sections
      .filter((section) => section.frames.every((id) => dragged.has(id)))
      .map((section) => section.id),
  )
  // Where each section is without what's being dragged: what a frame is dropped on or out of.
  const staying = sections.map((section) => ({
    section,
    box: sectionBounds(
      { ...section, frames: section.frames.filter((id) => !dragged.has(id)) },
      frames,
    ),
  }))
  const homes = sectionsByFrame(sections)
  const at = byId(frames)
  // Where each section was, looked at once however many of its frames were dragged.
  const areas = new Map<string, Box | null>()
  const areaBefore = (section: BoardSection) => {
    if (!areas.has(section.id)) areas.set(section.id, sectionBounds(section, before))
    return areas.get(section.id)
  }
  const left = new Set<string>()
  const joined = new Map<string, string[]>()
  for (const id of moved) {
    const own = homes.get(id)
    if (own && whole.has(own.id)) continue
    const frame = at.get(id)
    if (!frame) continue
    const center = { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 }
    const home = own && areaBefore(own)
    if (home && contains(home, center)) continue
    const target = staying.find(
      ({ section, box }) => box && section.id !== own?.id && contains(box, center),
    )
    const into = target?.section.id ?? null
    // Out of its own section only when it has others left to stay without it.
    if (!into && own && !staying.find((entry) => entry.section.id === own.id)?.box) continue
    left.add(id)
    if (into) joined.set(into, [...(joined.get(into) ?? []), id])
  }
  const next = sections.map((section) => ({
    ...section,
    frames: [...section.frames.filter((id) => !left.has(id)), ...(joined.get(section.id) ?? [])],
  }))
  return cleanSections(next, frames)
}

/** The most pixels an export renders: the largest frame at 2×. */
const EXPORT_MAX_PIXELS = FRAME_MAX * FRAME_MAX * 4

/** The scale to export at: the one asked for, or the largest below it that stays in EXPORT_MAX_PIXELS (not under 1). */
export function exportScale(width: number, height: number, scale: number): number {
  const area = width * Math.min(height, FRAME_MAX)
  let fit = scale
  while (fit > 1 && area * fit * fit > EXPORT_MAX_PIXELS) fit--
  return fit
}

/**
 * Where each frame goes in an export folder, named for it: `summer-sale.png`. Frames from
 * more than one section go in a folder per section, and frames in none at the top.
 */
export function exportPaths(
  ids: readonly string[],
  frames: readonly BoardFrameLayout[],
  sections: readonly BoardSection[],
  extension = 'png',
  suffix = '',
): { id: string; path: string }[] {
  const wanted = new Set(ids)
  const homes = sectionsByFrame(sections)
  const chosen = frames.filter((frame) => wanted.has(frame.id))
  const groups = new Set(chosen.map((frame) => homes.get(frame.id)?.id ?? null))
  const nested = groups.size > 1
  const folders = new Map<string | null, string>()
  const takenFolders = new Set<string>()
  const taken = new Map<string, Set<string>>()
  return chosen.map((frame) => {
    const section = nested ? homes.get(frame.id) : null
    let folder = ''
    if (section) {
      folder = folders.get(section.id) ?? frameId(section.name, takenFolders)
      folders.set(section.id, folder)
      takenFolders.add(folder)
    }
    const names = taken.get(folder) ?? new Set<string>()
    taken.set(folder, names)
    // Loose files share the top with the section folders.
    const name = frameId(frame.name, folder ? names : new Set([...names, ...takenFolders]))
    names.add(name)
    return {
      id: frame.id,
      path: folder ? `${folder}/${name}${suffix}.${extension}` : `${name}${suffix}.${extension}`,
    }
  })
}

/** The board area around every frame, for "zoom to fit"; null for an empty board. */
export function boardBounds(frames: readonly Box[]): Box | null {
  if (!frames.length) return null
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const frame of frames) {
    left = Math.min(left, frame.x)
    top = Math.min(top, frame.y)
    right = Math.max(right, frame.x + frame.width)
    bottom = Math.max(bottom, frame.y + frame.height)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/**
 * The camera that shows all of `area` within a view of `view`, with a margin, at most at
 * zoom `max` (100% unless given).
 */
export function fitCamera(
  area: Box | null,
  view: { width: number; height: number },
  margin = 64,
  max = 1,
): BoardCamera {
  if (!area || view.width <= 0 || view.height <= 0) return { x: -margin, y: -margin, zoom: 0.5 }
  const zoom = clampZoom(
    Math.min(
      max,
      (view.width - margin * 2) / Math.max(1, area.width),
      (view.height - margin * 2) / Math.max(1, area.height),
    ),
    BOARD_ZOOM_MIN,
  )
  return {
    x: area.x + area.width / 2 - view.width / 2 / zoom,
    y: area.y + area.height / 2 - view.height / 2 / zoom,
    zoom,
  }
}

/** A starter page for a frame the user adds by hand, for the agent (or them) to fill in. */
export function starterHtml(name: string) {
  const title = name.replace(/[<>&"]/g, '')
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      body { margin: 0; padding: 48px; font: 16px/1.5 system-ui, sans-serif; color: #6b6b6b; background: #fff; }
    </style>
  </head>
  <body>
    <p>${title}</p>
  </body>
</html>
`
}
