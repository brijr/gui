import type { SourceLocation } from '../shared/types'
import {
  openingTagEnd,
  sourceFrom,
  sourceLines,
  stillThere,
  type WrittenPlace,
} from './source-place'

/*
 * Astro's dev server names the file and place of each element in two attributes. From Astro 5
 * on, its toolbar takes them off again as soon as the page is there, and keeps them to itself.
 * So they're noted as they go, in a JavaScript world of Gui's own that the page can't reach.
 */

/** The world the notes are in */
export const NOTES_WORLD = 'gui-sources'
const FILE = 'data-astro-source-file'
const LOC = 'data-astro-source-loc'

/** Runs in that world before the page's own scripts: notes what the attributes were. */
export const NOTE_SOURCES = `{
  const notes = globalThis.guiSources = new WeakMap()
  new MutationObserver((records) => {
    for (const { target, attributeName, oldValue } of records) {
      let note = notes.get(target)
      if (!note) notes.set(target, note = {})
      note[attributeName] = oldValue
    }
  }).observe(document, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['${FILE}', '${LOC}'] })
}`

/**
 * Called on an element in that world: the sources of the element and those around it, the
 * closest first, as its attributes are or were. \`others\` are the places of elements beside and
 * around it from the same file. What a component of React, Svelte or Vue drew has none, but
 * Astro names the component's file. Untrusted.
 */
export const READ_SOURCES = `function () {
  const notes = globalThis.guiSources
  const source = (el) => {
    const file = el.getAttribute('${FILE}')
    if (file !== null) return { file, loc: el.getAttribute('${LOC}'), tag: el.localName, taken: false }
    const note = notes && notes.get(el)
    return note && note['${FILE}'] ? { file: note['${FILE}'], loc: note['${LOC}'], tag: el.localName, taken: true } : null
  }
  const lineage = []
  let slotted = false
  for (let el = this; el && lineage.length < 64; el = el.parentElement) {
    let own = source(el)
    if (el.localName === 'astro-slot') slotted = true
    else if (!own && el.localName === 'astro-island' && !slotted) {
      const url = el.getAttribute('component-url') || ''
      own = { file: url.replace(/^\\/(@fs(?=\\/)(\\/(?=[A-Za-z]:))?)?/, ''), loc: null, tag: '', taken: true }
    }
    lineage.push(own)
  }
  const others = []
  const add = (el) => {
    const at = source(el)
    if (at && at.file === lineage[0].file) others.push([at.loc, at.tag])
  }
  for (let el = this, up = 0; lineage[0] && el && up < 30; el = el.parentElement, up++) {
    if (up) add(el)
    for (let other = el.previousElementSibling, n = 0; other && n < 10; other = other.previousElementSibling, n++) add(other)
    for (let other = el.nextElementSibling, n = 0; other && n < 10; other = other.nextElementSibling, n++) add(other)
  }
  return { lineage, others: others.slice(0, 60), text: this.textContent.slice(0, 20000) }
}`

/** An element's source attributes; page data, unverified. */
export interface SourceTag {
  file: string
  /** `line:column` */
  loc: string | null
  /** What the element is, and what's around it, to check the place by; without, it isn't checked */
  seen?: Seen
}

interface Seen {
  /** '' for a component's file */
  tag: string
  /** The page has no attributes any more, or never had: they were noted */
  taken: boolean
  /** For the picked element only: the places near it in the same file, and its text */
  near: { others: [string, string][]; text: string } | null
}

const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length < max

/** Puts READ_SOURCES's answer, checked, into the element's own `lineage`. */
export function addSources(lineage: (SourceTag | null)[], answer: unknown) {
  if (!answer || typeof answer !== 'object') return
  const { lineage: read, others, text: words } = answer as Record<string, unknown>
  if (!Array.isArray(read) || !Array.isArray(others) || !text(words, 20_001)) return
  read.slice(0, 64).forEach((each: unknown, i) => {
    if (!each || typeof each !== 'object') return
    const { file, loc, tag, taken } = each as Record<string, unknown>
    if (!text(file, 1000) || !file || !text(tag, 100)) return
    const near = others
      .slice(0, 60)
      .map((other): [string, string] => [
        String(other?.[0]).slice(0, 20),
        String(other?.[1]).slice(0, 100),
      ])
    while (lineage.length < i) lineage.push(null)
    lineage[i] = {
      file,
      loc: text(loc, 20) ? loc : null,
      seen: { tag, taken: taken !== false, near: i === 0 ? { others: near, text: words } : null },
    }
  })
}

/** An opening tag longer than this isn't looked for. */
const MAX_TAG = 8000
const MAX_TAG_LINES = 200
const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/

/**
 * The tags Astro can mean by `loc`, none when the file has no such tag there. It says where the
 * first thing inside the element is, past the `<` or `<!--` that one starts with, or for an
 * element with nothing in it, where its own name is. So `<div><div /></div>` has one `loc` for
 * both. Its columns count from 1.
 */
export function tagsAt(lines: string[], loc: string | null, tag: string): WrittenPlace[] {
  const [, line, column] = (/^(\d{1,7}):(\d{1,7})$/.exec(loc ?? '') ?? []).map(Number)
  if (!line || !column || !tag || column > (lines[line - 1]?.length ?? -1) + 1) return []
  const found: WrittenPlace[] = []
  const own = sourceFrom(lines, line, column - 1)
  const end = openingTagEnd(own, tag)
  if (end !== null && (own[end - 2] === '/' || VOID.test(tag) || own.startsWith(`</${tag}`, end)))
    found.push({ line, column: column - 1, tag })
  let opening = lines[line - 1].slice(Math.max(0, column - 1 - MAX_TAG), column - 1)
  let top = line
  while (top > 1 && line - top < MAX_TAG_LINES) {
    if (opening.length + lines[top - 2].length > MAX_TAG) break
    opening = `${lines[--top - 1]}\n${opening}`
  }
  opening = opening.replace(/<(?:!--)?$/, '')
  for (let at = opening.lastIndexOf('<'), n = 0; at >= 0 && n < 20; n++) {
    if (openingTagEnd(opening, tag, at) === opening.length) {
      const above = opening.slice(0, at).split('\n')
      const before = top === line ? Math.max(0, column - 1 - MAX_TAG) : 0
      const [last] = above.slice(-1)
      found.push({ line: top + above.length - 1, column: before + last.length + 1, tag })
      break
    }
    at = at ? opening.lastIndexOf('<', at - 1) : -1
  }
  return found
}

/**
 * The place of a source tag whose `file` is really there, checked against it. It's exact only
 * for the picked element itself, as long as the file still has it there, all told. Text whose
 * place was noted is the agent's to edit: Gui can't tell yet that the words are written there.
 */
export async function locateNoted(
  { loc, seen }: SourceTag,
  file: string,
  projectRoot: string,
): Promise<SourceLocation | null> {
  const lines = await sourceLines(projectRoot, file)
  if (!lines || !seen) return null
  const { tag, taken, near } = seen
  const found = { file, ...(taken ? { agentEdits: true as const } : {}) }
  const [place, another] = tagsAt(lines, loc, tag)
  if (!place) {
    const line = Number(/^\d{1,7}/.exec(loc ?? '')?.[0] ?? 1)
    return { ...found, line: Math.max(1, Math.min(line, lines.length)), approximate: true }
  }
  const exact =
    near !== null &&
    !another &&
    near.others.every(([loc, tag]) => tagsAt(lines, loc, tag).length > 0) &&
    stillThere(lines, place, [], near.text)
  return { ...found, line: place.line, column: place.column, approximate: !exact }
}
