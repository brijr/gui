import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_PREVIEW_TEXT } from '../shared/preview-text'
import type { SourceLocation } from '../shared/types'
import { savedAs } from './site-watch'
import { sourceLines } from './source-place'
import { resolveEditableSource } from './tab-helpers'
import { collapseText } from './text-edit'
import { lineAndColumn } from './written-tag'

/*
 * Where a text of a plain HTML page is written, in the file Gui's own server sent for it
 * (static-server.ts). No framework names a place there, and the same words can also be a
 * script's. So it counts texts: the page has as many with these words as the file, as Chromium
 * reads it, and none of them was ever taken away or changed. Then they are the file's own, still
 * in its order, and the first on the page is the first in the file.
 */

const MAX_SOURCE_BYTES = 2_000_000
/** Scripts and data the page loaded that are looked through for the words */
const MAX_SCRIPTS = 40
/** On the marked copy of the file: where in it each tag starts */
const MARK = 'data-gui-written-at'

/**
 * Runs in Gui's world (`NOTES_WORLD`) before the page's own scripts: notes each text that is
 * taken off the page or changed. `from`: only the text itself was, out of this element.
 */
export const NOTE_TEXTS = `{
  const notes = globalThis.guiTexts = { gone: new Map(), root: null }
  const note = (text, data, from) => {
    const words = data.length <= ${MAX_PREVIEW_TEXT} && data.replace(/\\s+/g, ' ').trim()
    if (!words || !notes.gone) return
    const seen = notes.gone.get(words) || []
    if (!seen.length) notes.gone.set(words, seen)
    const same = (one) => one.text.deref() === text && (one.from && one.from.deref()) === from
    if (seen.length > 50 || seen.some(same)) return
    seen.push({ text: new WeakRef(text), from: from && new WeakRef(from) })
    // A page that never stops changing: nothing on it is sure any more.
    if (notes.gone.size > 20000) notes.gone = null
  }
  new MutationObserver((records) => {
    notes.root = notes.root || document.documentElement
    for (const { type, target, oldValue, removedNodes } of records) {
      if (type === 'characterData') {
        if (target.nodeType === 3) note(target, oldValue, target.parentNode)
        continue
      }
      for (const node of removedNodes) {
        if (node.nodeType === 3) note(node, node.data, target)
        const texts = document.createTreeWalker(node, 4)
        while (texts.nextNode()) note(texts.currentNode, texts.currentNode.data, null)
      }
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, characterDataOldValue: true })
}`

/** Called in that world: what Gui's server said of the page (`servedAs`), and its scripts. */
export const SERVED_BY = `function () {
  const [page] = performance.getEntriesByType('navigation')
  const by = page && page.serverTiming.find(({ name }) => name === 'gui')
  const loaded = performance.getEntriesByType('resource').map(({ name }) => new URL(name))
  const scripts = loaded.filter((url) => url.origin === location.origin && /\\.(?:[cm]?js|json)$/i.test(url.pathname))
  return { by: by ? by.description : null, scripts: scripts.slice(0, ${MAX_SCRIPTS}).map((url) => url.pathname) }
}`

/**
 * Called on the element in that world, with the file as `html`, marked, and the element's
 * `words` before the user's edit, which it shows already. Where its tag starts, and the page's
 * own scripts; null when it isn't sure.
 */
export const FIND_WRITTEN = `function (html, words, mark) {
  const notes = globalThis.guiTexts
  const inside = Array.from(this.childNodes).filter((node) => node.nodeType !== 8)
  const text = inside[0]
  if (!notes || !notes.gone || notes.root !== document.documentElement) return null
  if (inside.length !== 1 || text.nodeType !== 3) return null
  const those = (page) => {
    const found = []
    const texts = page.createTreeWalker(page, 4)
    while (texts.nextNode()) {
      const node = texts.currentNode
      const said = node === text ? words : node.data.replace(/\\s+/g, ' ').trim()
      // Without scripts, what's in here would be on the page.
      if (said === words && !node.parentElement.closest('noscript')) found.push(node)
    }
    return found
  }
  const page = new DOMParser().parseFromString(html, 'text/html')
  const shown = those(document)
  const written = those(page)
  if (shown.length !== written.length) return null
  // Taken away and put back (as Gui's own editing does), it's the same text in the same place.
  // Moved with what's around it, it may have passed another one.
  const gone = notes.gone.get(words) || []
  const back = ({ text, from }) => {
    const node = text.deref()
    return shown.includes(node) && (from ? node.parentNode === from.deref() : shown.length === 1)
  }
  if (gone.length > 50 || !gone.every(back)) return null
  const el = written[shown.indexOf(text)].parentElement
  const at = el.getAttribute(mark)
  // The parser itself can make two elements of one tag.
  if (el.localName !== this.localName || at === null || page.querySelectorAll('[' + mark + '="' + at + '"]').length !== 1) return null
  return {
    at: Number(at),
    scripts: Array.from(page.scripts, (script) => script.textContent).join('\\n'),
  }
}`

/** Calls a function on the element in Gui's world; its answer is page data. */
type Ask = (fn: string, args?: unknown[]) => Promise<unknown>

/**
 * Where the element that said `before` is written, in a page of the plain HTML project at
 * `root`; null unless it's sure, and for what the agent does better. A file saved after this
 * began, or that isn't UTF-8, is `rewriteText`'s to refuse.
 */
export async function findServed(
  ask: Ask,
  root: string,
  before: string,
): Promise<SourceLocation | null> {
  const words = collapseText(before)
  if (!words) return null
  const served = record(await ask(SERVED_BY))
  const [, name, saved, start] =
    /^(\S{1,8000}) ([\d.:]{1,60})(?: (\S{1,8000}))?$/.exec(String(served?.by ?? '')) ?? []
  if (!name) return null
  const file = decoded(name)
  // The page's addresses start in this folder of the project, not in the project's own.
  const folder = start ? decoded(start) : ''
  const path = file && (await resolveEditableSource(root, file))
  if (!file || !path || folder === null || !/\.html?$/i.test(path)) return null
  const unchanged = async () => {
    const info = await stat(path).catch(() => null)
    return info !== null && savedAs(info) === saved && info.size <= MAX_SOURCE_BYTES
  }
  if (!(await unchanged())) return null
  const source = await readFile(path, 'utf8')
  // A byte order mark isn't part of the page.
  const skip = source.startsWith('\uFEFF') ? 1 : 0
  const marked = source
    .slice(skip)
    .replace(/<[a-z][^\s/>]*/gi, (tag, at: number) => `${tag} ${MARK}="${at + skip}"`)
  const found = record(await ask(FIND_WRITTEN, [marked, words, MARK]))
  const at = found?.at
  if (!found || typeof at !== 'number' || source[at] !== '<') return null

  // A script that has the words as a text of its own may put them there (another language, say):
  // both places have to change.
  const said = new RegExp(`(["'\`])\\s*${words.split(' ').map(literal).join('\\s+')}\\s*\\1`)
  const scripts = Array.isArray(served?.scripts) ? served.scripts.slice(0, MAX_SCRIPTS) : []
  const texts = [String(found.scripts ?? '')]
  for (const script of scripts) {
    const from = decoded(String(script))?.slice(1)
    const lines = from ? await sourceLines(root, join(folder, from)) : null
    if (lines) texts.push(lines.join('\n'))
  }
  if (texts.some((text) => said.test(text))) return null
  if (!(await unchanged())) return null
  return { file, ...lineAndColumn(source, at), approximate: false, atTag: true }
}

const literal = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function decoded(text: string) {
  try {
    return decodeURIComponent(text)
  } catch {
    return null
  }
}
