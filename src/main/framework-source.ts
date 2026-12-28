import type { SourceLocation } from '../shared/types'
import { sourceLines, stillThere, type WrittenPlace } from './source-place'
import { projectRelativePath } from './source-resolver'

/**
 * Page JavaScript, called on an element: where Svelte's (5 and 4) and Preact's dev builds say
 * it was written. They keep that on the element, or in the tree Preact drew it from; nothing
 * is asked of the server. For a package's element it's where the app uses the component, and
 * for one that no template wrote ({@html}), the closest element around it (`near`). `others`
 * are the places of elements beside and around it from the same file, the closest first, and
 * `files` those of the components around it. Untrusted, like REACT_INFO.
 */
export const WRITTEN = `function () {
  const own = (file) => typeof file === 'string' && file.length < 1000 && !/(^|[\\\\/])(node_modules|\\.svelte-kit)[\\\\/]/.test(file)
  const files = []
  const others = []
  let place = null
  let near = false
  const addFile = (file) => { if (own(file) && files.length < 20 && !files.includes(file)) files.push(file) }
  const addOther = (at) => { if (at && at.file === place.file) others.push([at.line, at.column, at.tag]) }

  // Svelte 4 counts lines from 0, and has the character too.
  const written = (node) => {
    const loc = node.__svelte_meta && node.__svelte_meta.loc
    return loc && own(loc.file) ? { file: loc.file, line: loc.line + ('char' in loc ? 1 : 0), column: loc.column + 1, tag: node.localName } : null
  }
  place = written(this)
  const meta = this.__svelte_meta
  if (meta) {
    for (let by = meta.parent, n = 0; by && n < 200; by = by.parent, n++) {
      if (!own(by.file)) continue
      if (!place) { place = { file: by.file, line: by.line, column: by.column + 1, tag: '' }; near = true }
      if (place) { addFile(place.file); addFile(by.file) }
    }
  }
  for (let node = this.parentElement, up = 0; !place && node && up < 10; node = node.parentElement, up++) {
    place = written(node)
    near = true
  }
  // Hydrating, Svelte 5 gives its places out in order, also to elements that aren't the template's
  // own: a component's, {@html}'s. Those have a comment beside them, every one after them is off,
  // and the last are left without. (SvelteKit's own script never has one.)
  const isIts = (node) => { const at = node && written(node); return !!at && at.file === place.file }
  const beside = (node, way, is) => { for (let at = node[way]; at; at = at[way]) if (is(at)) return true; return false }
  for (let node = this; place && !near && isIts(node); node = node.parentElement) {
    near = beside(node, 'previousSibling', (at) => at.nodeType === 8) && beside(node, 'nextElementSibling', (at) => !at.__svelte_meta && !(at.localName === 'script' && at.text.includes('__sveltekit')))
  }
  if (place) {
    addFile(place.file)
    for (let node = this, up = 0; !near && node && up < 30; node = node.parentElement, up++) {
      if (up) addOther(written(node))
      for (let other = node.previousElementSibling, n = 0; other && n < 10; other = other.previousElementSibling, n++) addOther(written(other))
      for (let other = node.nextElementSibling, n = 0; other && n < 10; other = other.nextElementSibling, n++) addOther(written(other))
    }
    return { place, near, others, files }
  }

  // Preact: from the container (or another part of the page it drew) down to the element.
  // __k are a node's children, __e the element it drew.
  let container = this.parentElement
  while (container && !container.__k) container = container.parentElement
  if (!container) return null
  const path = []
  let seen = 0
  const find = (vnode) => {
    if (!vnode || typeof vnode !== 'object' || ++seen > 20000 || path.length > 500) return false
    const drew = typeof vnode.type === 'string' ? vnode.__e : null
    if (drew && !drew.contains(this)) return false
    path.push(vnode)
    if (drew === this || (Array.isArray(vnode.__k) && vnode.__k.some(find))) return true
    path.pop()
    return false
  }
  if (!find(container.__k)) return null
  const jsx = (vnode) => {
    const at = vnode && vnode.__source
    return at && own(at.fileName) ? { file: at.fileName, line: at.lineNumber, column: at.columnNumber, tag: typeof vnode.type === 'string' ? vnode.type : '' } : null
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const at = jsx(path[i])
    if (!at) continue
    if (!place) { place = at; near = i !== path.length - 1 }
    addFile(at.file)
  }
  if (!place) return null
  for (let i = path.length - 1; i > 0 && !near; i--) {
    const siblings = path[i - 1].__k
    const at = siblings.indexOf(path[i])
    for (const vnode of [path[i - 1], ...siblings.slice(Math.max(0, at - 10), at + 11)]) if (vnode && typeof vnode.type === 'string') addOther(jsx(vnode))
  }
  return { place, near, others, files }
}`

export interface Written {
  file: string
  place: WrittenPlace
  near: boolean
  others: WrittenPlace[]
  files: string[]
}

const DYNAMIC = 'svelte:element'
/** An element's name; '' for a component's. */
const TAG = /^(?:[A-Za-z][\w:.-]{0,79})?$/
const isAt = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) < 1e7

function parsePlace(line: unknown, column: unknown, tag: unknown): WrittenPlace | null {
  if (!isAt(line) || !isAt(column) || typeof tag !== 'string' || !TAG.test(tag)) return null
  return { line, column, tag }
}

/** WRITTEN's answer, checked; null when it isn't one. */
export function parseWritten(value: unknown): Written | null {
  if (!value || typeof value !== 'object') return null
  const { place: at, near, others, files } = value as Record<string, unknown>
  if (!at || typeof at !== 'object' || !Array.isArray(others) || !Array.isArray(files)) return null
  const { file, line, column, tag } = at as Record<string, unknown>
  const place = parsePlace(line, column, tag)
  if (!place || typeof file !== 'string' || !file || file.length > 1000) return null
  const around = others.slice(0, 60).map((each) => {
    const [line, column, tag] = Array.isArray(each) ? (each as unknown[]) : []
    return parsePlace(line, column, tag)
  })
  const isPath = (each: unknown) => typeof each === 'string' && each.length <= 1000
  return {
    file,
    place,
    // A place that can't be one says as little for the element's as one that's gone.
    near: near !== false || around.includes(null),
    others: around.filter((each) => each !== null),
    files: (files.slice(0, 20) as string[]).filter(isPath),
  }
}

/**
 * The place, when its file is the project's. It's only called exact if the file still has the
 * element there (`stillThere`); `text` is what the page shows in it.
 */
export async function locateWritten(
  { file: path, place, near, others }: Written,
  projectRoot: string,
  text: string,
): Promise<SourceLocation | null> {
  const file = projectRelativePath(path, projectRoot)
  const lines = file && (await sourceLines(projectRoot, file))
  if (!file || !lines) return null
  const { line, column } = place
  // <svelte:element> is the one tag that isn't named after the element.
  const asWritten = (at: WrittenPlace) =>
    lines[at.line - 1]?.startsWith(DYNAMIC, at.column) ? { ...at, tag: DYNAMIC } : at
  if (!near && stillThere(lines, asWritten(place), others.map(asWritten), text))
    return { file, line, column, approximate: false }
  return { file, line: Math.min(line, lines.length), approximate: true }
}
