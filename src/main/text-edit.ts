import { isUtf8 } from 'node:buffer'
import { type FileHandle, open, readFile, stat } from 'node:fs/promises'
import type { ElementContext } from '../shared/types'
import { offsetOf } from './jsx-source'

/** Source files larger than this aren't rewritten in place; the agent edits them. */
const MAX_SOURCE_BYTES = 2_000_000
/**
 * The files page copy is rewritten in: JSX, Vue, Svelte, Astro and HTML, whose rules for text
 * the checks below know. The page says which file wrote an element, so every other file in the
 * project (config, scripts, data, other languages' templates) is the agent's to change.
 */
const REWRITABLE = /\.(?:jsx?|tsx|vue|svelte|astro|html?)$/i
/** An opening tag longer than this isn't looked for; the agent takes the edit. */
const MAX_TAG = 2000
/** Elements whose content is code rather than text. */
const CODE_ELEMENTS = new Set(['script', 'style'])
const CLOSING_TAG = /^<\/([A-Za-z][\w.:-]*)\s*>/
/**
 * What is never plain text somewhere this text could land: markup and expression delimiters
 * (HTML, JSX, Astro, templates built on braces), anything a later reader would decode (a
 * backslash escape, a character reference with or without its semicolon, a percent escape),
 * a comment's end, and control characters.
 */
const NOT_PLAIN = /[<>{}\\]|&[#a-z0-9]|%[0-9a-f]{2}|\*\/|\p{Cc}/iu
/** Where a tag says itself what the element holds, or how it's read, what's written in it may not be shown. */
const OWN_CONTENT =
  /\b(?:v-(?:text|html|pre)|set:(?:text|html)|is:raw|innerHTML|innerText|textContent)\b/i
const QUOTES = ['"', "'", '`']

/** Text as the page shows it: runs of whitespace are one space, none at either end. */
export function collapseText(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * `source` with the page copy `before` rewritten as `after`, or null when that can't be done
 * safely by hand. Both texts come from the page, whose scripts can set them to anything, so
 * this only ever swaps plain text for plain text:
 *
 * - `before` must be all that an element holds, between its own opening and closing tags
 *   (`<h1 …>` and `</h1>`, whitespace aside). Text anywhere else (a string, an attribute, a
 *   comment, code that happens to read the same) isn't touched.
 * - With `place`, where the element was written, only its own text is meant (`ownTag`). The
 *   same words elsewhere in the file aren't what the page showed: that came from a prop, a list
 *   or a database. Without (a canvas frame, a page of its own), they must be there once.
 * - Neither text may hold anything that isn't literal wherever markup can sit: see
 *   `NOT_PLAIN`, and a quote that could end a string or attribute the markup is inside.
 *
 * Whitespace in the source may differ from the page's (JSX and HTML wrap lines), so it
 * matches any run of it.
 */
export function replaceText(
  source: string,
  before: string,
  after: string,
  place: TagPlace | null = null,
): string | null {
  const old = collapseText(before)
  const next = collapseText(after)
  if (!old || next === old) return null
  const own = place && ownTag(source, place)
  const pattern = new RegExp(old.split(' ').map(escapeRegExp).join('\\s+'), 'g')
  const found: { start: number; end: number }[] = []
  for (const match of source.matchAll(pattern)) {
    const start = match.index
    const end = start + match[0].length
    const tag = tagAround(source, start, end)
    if (tag === null || (place && tag !== own)) continue
    // A component gets both its attributes and its text: which of them the page shows is
    // only sure when the words aren't in both.
    const given = place && !source.startsWith(`<${place.tag}`, tag)
    if (given && collapseText(source.slice(tag, start)).includes(old)) return null
    if (place && OWN_CONTENT.test(source.slice(tag, start))) return null
    found.push({ start, end })
  }
  if (found.length !== 1) return null
  const [{ start, end }] = found
  if (!isPlain(old, source, start, end) || !isPlain(next, source, start, end)) return null
  return source.slice(0, start) + next + source.slice(end)
}

/**
 * Where the tag at `place` starts: at its column, or if that isn't known (React 18 names only
 * the line), the one tag of the line that can be the element's: by its name, or a component,
 * which can draw anything.
 */
function ownTag(source: string, { line, column, tag }: TagPlace): number | null {
  const from = offsetOf(source, line, 1)
  if (from < 0) return null
  const [text] = source.slice(from).split('\n', 1)
  let at = [...text.matchAll(/<([A-Za-z_$][\w$.:-]*)/g)].filter(
    ([, name]) => name === tag || /^[^a-z]|\./.test(name),
  )
  // Past other characters, a tool may count in bytes, which can be another tag's column here.
  if (column && /^[\t\x20-\x7e]*$/.test(text.slice(0, column - 1)))
    at = at.filter(({ index }) => index === column - 1)
  return at.length === 1 ? from + at[0].index : null
}

/**
 * Where the element starts of which `source` from `start` to `end` is all it holds: whitespace
 * aside, its opening tag ends right before and the closing tag of the same name follows. Null
 * when it's no such text; a code element's content (`<script>`, `<style>`) isn't.
 */
function tagAround(source: string, start: number, end: number): number | null {
  let after = end
  while (/\s/.test(source[after] ?? '')) after++
  if (source[after] !== '<') return null
  let before = start
  while (before > 0 && /\s/.test(source[before - 1])) before--
  if (source[before - 1] !== '>') return null
  const name = CLOSING_TAG.exec(source.slice(after, after + MAX_TAG))?.[1]
  if (!name || CODE_ELEMENTS.has(name.toLowerCase())) return null
  // The nearest `<` before the text starts the tag that ends there: it has to be this
  // element's own, still open. A child's tag, a closing tag or a self-closed one isn't.
  const head = source.slice(Math.max(0, before - MAX_TAG), before)
  const tag = head.slice(head.lastIndexOf('<'))
  const opens =
    tag.startsWith(`<${name}`) && /^[\s>]/.test(tag.slice(name.length + 1)) && !tag.endsWith('/>')
  return opens ? before - tag.length : null
}

/**
 * Whether `text` stays literal text between `start` and `end` of `source`, whatever that
 * markup is inside. Markup can sit in a string or an attribute (`innerHTML = '<p>Hi</p>'`),
 * and only a quote that shows up on both sides of it could be closing one.
 */
function isPlain(text: string, source: string, start: number, end: number) {
  if (NOT_PLAIN.test(text)) return false
  return !QUOTES.some(
    (quote) =>
      text.includes(quote) &&
      source.lastIndexOf(quote, start - 1) !== -1 &&
      source.indexOf(quote, end) !== -1,
  )
}

/** Where an element's own tag was written: from 1, the column if it's known. */
export interface TagPlace {
  line: number
  column: number | null
  /** What the element is */
  tag: string
}

/**
 * Where the text of the page's `element` may be rewritten: only where its source is known to be
 * in the file as it is now. A place that's only near, or a file alone, is the agent's to look into.
 */
export function writtenAt(
  element: Pick<ElementContext, 'source' | 'tag'> | null | undefined,
): TagPlace | null {
  const source = element?.source
  if (!source || source.approximate || source.swapped) return null
  return { line: source.line, column: source.column ?? null, tag: element.tag }
}

/**
 * Whether one line of plain text would lose something of `text`, as the page has it: line breaks
 * and spaces it shows as they are (`<pre>`), or a space that doesn't break.
 */
export function losesSpace(text: string, whiteSpace = '') {
  const kept = /^(?:pre|break)/.test(whiteSpace) && /\s{2}|[^\S ]/.test(text.trim())
  return kept || /[^\S\t\n\f\r ]/.test(text.trim())
}

/** All of `bytes`, from the file's start: a nearly full disk can take part of them without an error. */
async function writeOver(handle: FileHandle, bytes: Buffer) {
  for (let done = 0; done < bytes.length; ) {
    const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, done)
    if (bytesWritten === 0) throw new Error('The disk took none of the text.')
    done += bytesWritten
  }
}

/**
 * Writes `next` over `was` in a file of the user's, which stays the same file: its rights, links
 * and attributes. Never through `writeFile`, which empties it first: a dev server could read it
 * then, and a full disk left it so. What a shorter text leaves over is blank until it's cut off.
 */
async function overwrite(file: string, was: Buffer, next: Buffer) {
  const handle = await open(file, 'r+')
  try {
    const blank = Buffer.alloc(Math.max(0, was.length - next.length), '\n')
    await writeOver(handle, Buffer.concat([next, blank]))
    if (blank.length > 0) await handle.truncate(next.length)
  } catch (error) {
    // The old text fits where it was, however full the disk.
    await writeOver(handle, was)
    await handle.truncate(was.length)
    throw error
  } finally {
    await handle.close()
  }
}

/**
 * Rewrites the page copy `before` as `after` in `file`, as `replaceText` would; whether it
 * did. The dev server's hot reload, or the canvas's, shows the change. `place` was found at
 * `since`: a file saved later can have moved it.
 */
export async function rewriteText(
  file: string,
  before: string,
  after: string,
  place: TagPlace | null = null,
  since = Number.POSITIVE_INFINITY,
): Promise<boolean> {
  try {
    if (!REWRITABLE.test(file)) return false
    const info = await stat(file)
    if (info.size > MAX_SOURCE_BYTES || info.ctimeMs >= since) return false
    const bytes = await readFile(file)
    // Written back as text, other bytes would be lost.
    if (!isUtf8(bytes)) return false
    const next = replaceText(bytes.toString('utf8'), before, after, place)
    if (next === null) return false
    await overwrite(file, bytes, Buffer.from(next))
    return true
  } catch (error) {
    console.error('[gui] couldn’t write the text into its source', error)
    return false
  }
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
