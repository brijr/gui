import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Build, CodeAt } from './source-map-protocol'
import {
  isBuiltFrom,
  type ReadFromApp,
  type SourceLocation,
  type StackFrame,
} from './source-resolver'
import { findInTemplate, findWritten, type Look, lineAndColumn } from './written-tag'

/** What the page says beside a place in the code: how far to trust it. Untrusted. */
export interface PlaceFacts {
  /** When the page began to load, in ms like a file's times */
  since: number
  /** Scripts the place can be of, and when the page asked for each */
  scripts: { url: string; at: number; size?: number }[]
  /** The component that drew it, as its code is in the page */
  code: string | null
  /** That one and those around it, nearest first, where V8 says each is in its script */
  within?: CodeAt[]
  /** The place is of the element's last drawing; otherwise it may be of an earlier one */
  last: boolean
  look: Look | null
  /** React 18 has the place in the file itself: the last drawing's is one of these */
  places: Place[]
  /** and those of what's around it, in the same file */
  near: Place[]
}

/** `tag`: null for a component's */
type Place = { line: number; column?: number; tag: string | null }

interface PlaceOptions {
  projectRoot: string
  /** The app's own server */
  origin: string | null
  /** The component that drew it, by name */
  owner?: string
  /** The app is at a name of its own (`ResolveOptions.read`) */
  read?: ReadFromApp
  /** For tests without a worker */
  builtFrom?: typeof isBuiltFrom
}

const JSX_FILE = /\.[cm]?[jt]sx?$/i
/** How long a dev server may take to see that a file was saved */
const SERVER_NOTICES_MS = 2000
const MAX_SOURCE_BYTES = 2_000_000
/**
 * Lines Vite's React plugin 4.4 to 4.7 puts on top of a file before React 18's places are
 * counted: none, those for a component, those for a class component.
 */
const LINES_ON_TOP = [0, 19, 3]

/**
 * The place React gave for an element, in the file as it is now. Exact only if the page runs the
 * file as last saved and the place is of the element's last drawing, or if one tag alone can
 * have written it; otherwise it's the best guess, approximate. `frame`: what the place was
 * mapped from, before this; null for a place in the file itself (React 18).
 */
export async function placeNow(
  found: SourceLocation,
  frame: StackFrame | null,
  { projectRoot, origin, owner, read, builtFrom = isBuiltFrom }: PlaceOptions,
  { since, scripts, code, within = [], last, look, places, near }: PlaceFacts,
): Promise<SourceLocation> {
  // Code that ran on the server: what it names is what was built, with no tags in it.
  if (frame && !/^(?:https?|webpack-internal):/i.test(frame.url)) return found
  const guess = { ...found, approximate: true }
  try {
    const path = join(projectRoot, found.file)
    const info = await stat(path)
    // When the page got the code the place is of; Vite names a hot update by its time. Got just
    // after a save, it can still be the code of before.
    const loaded = scripts.flatMap(({ url, at }) => (url === frame?.url ? at : []))
    const got = Math.max(since, stampOf(frame?.url), ...loaded)
    const isNew = got - SERVER_NOTICES_MS >= info.ctimeMs
    const mapped = frame !== null && !found.approximate
    if (info.size > MAX_SOURCE_BYTES) return guess
    const text = await readFile(path, 'utf8')
    const lines = text.split('\n')
    const url = frame?.url ?? ''
    const inScript = /^https?:/i.test(url)
    const isSent = (script: string, build: Build) => builtFrom(script, build, read)
    // Otherwise the code the page runs shows whether it has the file as saved. A place of the last
    // drawing, but from before the save, is of older code all the same.
    const isCurrent = async (has = /(?:)/) => {
      if (isNew) return isServed()
      if (!origin || !code || !has.test(code) || (last && frame && got < info.ctimeMs)) return false
      const of = (file: string) => scripts.filter(({ url }) => pathOf(url).endsWith(`/${file}`))
      // Nuxt serves what's in `app` without it.
      const [served, ...again] = [of(found.file), of(found.file.replace(/^app\//, ''))].flat()
      // Vue keeps attributes outside of that code. Only an update named by a time after the save
      // has the new ones, once a second save or an import can't have confused the server.
      const updated = [served, ...again].some((script) => stampOf(script?.url) >= info.ctimeMs)
      const settled = updated && Date.now() - SERVER_NOTICES_MS >= info.ctimeMs
      if (/\b_hoisted_\d/.test(code) && !settled) return false
      const script = new URL(served?.url ?? encodeURI(`/${found.file}`), origin)
      const build = { code, source: text, file: found.file }
      return script.origin === origin && isBuilt(script.href, build, info.ctimeMs, isSent)
    }
    // However new the page is, the server can have missed one of two quick saves, or seen it late.
    const isServed = async () => {
      const its = scripts.find(({ url }) => pathOf(url).endsWith(`/${found.file}`))?.url
      const script = inScript ? url : !frame && JSX_FILE.test(path) && its
      if (!script) return true
      // Code of another file (a render prop's) says nothing of this one.
      const isOwn = inScript || lineOf(lines, owner) !== null
      if (!origin || !script.startsWith(`${origin}/`) || (isOwn && !code)) return false
      const build = { code: isOwn ? code : null, source: text, file: found.file, marked: true }
      return isBuilt(script, build, info.ctimeMs, isSent)
    }
    // Saving another file can have moved it in a script of many. What a component keeps (in a
    // state) is of the code it had then: a newer script says nothing of it. One as long isn't newer:
    // for two files saved at once, Vite sends the same again.
    const isInPlace = async () => {
      const its = scripts.find((one) => one.url === url)
      const newer = scripts.some(
        ({ url: other, at, size }) =>
          at > got && pathOf(other) === pathOf(url) && !(size && size === its?.size),
      )
      if (!frame || !origin || !url.startsWith(`${origin}/`) || newer) return false
      const at = { line: frame.line, column: frame.column, found, within }
      return isSent(url, { code, source: text, file: found.file, marked: true, at })
    }
    // React's own numbers in that code, in the file's lines
    const holds = (line: number) => new RegExp(`lineNumber:\\s*${line}\\b`)
    const isGiven = last && mapped && (isNew || (await isCurrent(holds(found.line))))
    if (isGiven && (await isInPlace())) return found
    if (!frame) {
      const place = placeAsWritten(lines, places, near)
      if (place) {
        const exact = await isCurrent(holds(place.of))
        return { ...found, line: place.line, column: undefined, approximate: !exact }
      }
    }
    if (look && path.endsWith('.vue')) {
      const at = findInTemplate(text, look)
      if (at === null) return guess
      return { ...found, ...lineAndColumn(text, at), approximate: !(await isCurrent()) }
    }
    if (!look || !JSX_FILE.test(path)) return guess
    // Another component can have one that fits. Unless the component itself made it, and not a
    // function whose name may be anyone's, the whole file counts.
    const own = frame && frame.functionName === owner ? lineOf(lines, owner) : null
    const [from, to] = around(lines, own)
    const at = findWritten(text, look, from, to)
    if (at === null) return guess
    const place = { ...found, ...lineAndColumn(text, at) }
    // Where the two don't agree, one is of other code.
    const [first, end] = around(lines, isNew && mapped ? found.line : null)
    const agree = isGiven ? place.line === found.line : first <= at && at < end
    return { ...place, approximate: !(agree && (await isCurrent())) }
  } catch {
    return guess
  }
}

/** Scripts and code known to be of a file saved then; that stays so. */
const built = new Set<string>()

async function isBuilt(script: string, build: Build, saved: number, builtFrom: typeof isBuiltFrom) {
  // Two saves can have the same time: Windows counts it in steps of 16 ms.
  const source = createHash('sha256').update(build.source).digest('hex')
  const key = `${script}\0${saved}\0${source}\0${build.marked}\0${build.code}`
  if (built.has(key)) return true
  if (!(await builtFrom(script, build))) return false
  if (built.size >= 20) built.clear()
  built.add(key)
  return true
}

/** The time Vite names a hot update by. */
const stampOf = (url = '') => Number(/[?&]t=(\d{13})(?!\d)/.exec(url)?.[1] ?? 0)

function pathOf(url: string) {
  try {
    return decodeURIComponent(new URL(url).pathname)
  } catch {
    return ''
  }
}

/** The one of `places` that fits the file, with as many lines on top (`of`) as `near` says. */
function placeAsWritten(lines: string[], places: Place[], near: Place[]) {
  for (const fits of [startsAt, isOn]) {
    const at = (place: Place, count: number) => fits(lines[place.line - 1 - count] ?? '', place)
    const found = LINES_ON_TOP.filter((count) => near.every((place) => at(place, count))).flatMap(
      (count) =>
        places
          .filter((place) => at(place, count))
          .map(({ line }) => ({ of: line, line: line - count })),
    )
    if (found.length) return found.every(({ line }) => line === found[0].line) ? found[0] : null
  }
  return null
}

/** Whether a name in a file can be `tag`: a capitalized one can draw anything. */
const canBe = (name: string, tag: string | null) =>
  tag === null || name === `<${tag}` || /^<[A-Z_$]|\./.test(name)

const TAGS = /<(?:[A-Za-z_$][\w$.:-]*|>)/g

const startsAt = (line: string, { column = 0, tag }: Place) => {
  const name = column > 0 && /^<(?:[\w$.:-]+|>)/.exec(line.slice(column - 1, column + 100))?.[0]
  return !!name && canBe(name, tag)
}

/** Some builds keep a place's line, but not its column. */
const isOn = (line: string, { tag }: Place) =>
  line.length < 2000 && (line.match(TAGS) ?? []).some((name) => canBe(name, tag))

/** The line that declares a component, when there's one. */
function lineOf(lines: string[], name = '') {
  if (!/^\w+$/.test(name)) return null
  const declares = new RegExp(`\\b(?:function|const|let|var)\\s+${name}\\b`)
  const found = lines.flatMap((line, i) => (declares.test(line) ? [i + 1] : []))
  return found.length === 1 ? found[0] : null
}

/** From the line after a closing bracket at a line's start to the next: around `line`, if given. */
function around(lines: string[], line: number | null) {
  const ends = (text: string) => /^[})\]]/.test(text)
  let first = line === null ? 0 : Math.min(line, lines.length) - 1
  let last = line === null ? lines.length - 1 : first
  while (first > 0 && !ends(lines[first - 1])) first--
  while (last < lines.length - 1 && !ends(lines[last])) last++
  const length = (part: string[]) => part.reduce((sum, text) => sum + text.length + 1, 0)
  const from = length(lines.slice(0, first))
  return [from, from + length(lines.slice(first, last + 1))]
}
