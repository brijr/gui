import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { nativeTheme, type WebContents } from 'electron'
import {
  CROP_MARGIN,
  pageFromViewport,
  pagePoint,
  pageRectFromViewport,
  viewportPointFrom,
  viewportRect,
  viewRectFromViewport,
} from '../shared/coords'
import { ACCENT, FILL } from '../shared/theme'
import type { ElementContext, Point, Rect, SourceLocation } from '../shared/types'
import { hintWords } from '../shared/voice'
import { locateWritten, parseWritten, WRITTEN } from './framework-source'
import {
  type BackgroundLayer,
  type ContrastInfo,
  computeContrast,
  extractTokens,
  formatRenderedFonts,
  type MatchedStylesPayload,
  type PlatformFontUsage,
} from './inspect-details'
import { addSources, locateNoted, NOTES_WORLD, READ_SOURCES, type SourceTag } from './noted-source'
import { PageArrival } from './page-arrival'
import { awaitCapture, drawnAgain, onScreen, ownScriptsCame, whileDrawing } from './page-capture'
import { type PlaceFacts, placeNow } from './react-place'
import {
  type DrawnElement,
  normalizeSourcePath,
  projectRelativePath,
  type ReadFromApp,
  resolveServed,
  resolveStack,
  type StackFrame,
} from './source-resolver'

const COMMAND_TIMEOUT_MS = 15_000
/** Gui's accent for the current appearance, as the protocol takes colors. */
function accent() {
  const hex = nativeTheme.shouldUseDarkColors ? ACCENT.dark : ACCENT.light
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
  return { r, g, b }
}

/**
 * The picked element's highlight in Gui's accent for the current appearance: the content
 * tinted, the padding lighter, the margin a neutral fill, an accent outline. No label: the
 * composer names the element, and a label would only cover the page around it. (While the
 * user picks, Gui's own overlay draws instead; see picker.ts.)
 */
function highlightConfig() {
  const dark = nativeTheme.shouldUseDarkColors
  const { r, g, b } = accent()
  return {
    showInfo: false,
    showStyles: false,
    showAccessibilityInfo: false,
    contentColor: { r, g, b, a: 0.18 },
    paddingColor: { r, g, b, a: 0.1 },
    marginColor: dark ? FILL.dark : FILL.light,
    borderColor: { r, g, b, a: 1 },
  }
}

/** Properties worth showing a designer or an agent, in reading order. */
const STYLE_KEYS = [
  'display',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'z-index',
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'aspect-ratio',
  'margin',
  'padding',
  'flex-direction',
  'flex-wrap',
  'flex',
  'align-items',
  'justify-content',
  'gap',
  'grid-template-columns',
  'grid-template-rows',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-transform',
  'text-decoration-line',
  'white-space',
  'color',
  'background-color',
  'background-image',
  'border-width',
  'border-style',
  'border-color',
  'border-radius',
  'box-shadow',
  'outline',
  'opacity',
  'transform',
  'transition',
  'overflow',
  'object-fit',
  'cursor',
]
/** Computed styles come back as longhands; these fold back into their shorthand. */
const BOX_SHORTHANDS: Record<string, string[]> = {
  margin: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
  padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
  'border-width': [
    'border-top-width',
    'border-right-width',
    'border-bottom-width',
    'border-left-width',
  ],
  'border-style': [
    'border-top-style',
    'border-right-style',
    'border-bottom-style',
    'border-left-style',
  ],
  'border-color': [
    'border-top-color',
    'border-right-color',
    'border-bottom-color',
    'border-left-color',
  ],
  'border-radius': [
    'border-top-left-radius',
    'border-top-right-radius',
    'border-bottom-right-radius',
    'border-bottom-left-radius',
  ],
}
/** `white-space` by its longhand `white-space-collapse`, where it keeps any */
const WHITE_SPACE: Record<string, string> = {
  preserve: 'pre-wrap',
  'preserve-breaks': 'pre-line',
  'break-spaces': 'break-spaces',
}
const DEFAULT_STYLE_VALUES = new Set([
  '',
  'none',
  'normal',
  'auto',
  '0px',
  'rgba(0, 0, 0, 0)',
  'static',
  'visible',
])
/** Initial values that are only noise for one specific property. */
const PROPERTY_DEFAULTS: Record<string, string[]> = {
  'flex-direction': ['row'],
  'flex-wrap': ['nowrap'],
  flex: ['0 1 auto'],
  'text-align': ['start'],
  opacity: ['1'],
  'object-fit': ['fill'],
  transition: ['all', 'all 0s ease 0s'],
  cursor: ['default'],
}
const MAX_HTML = 4000
const REACT_TIMEOUT_MS = 4000
/** It only reads what's there; the page can be stuck in a script of its own. */
const WRITTEN_TIMEOUT_MS = 1000

/**
 * Attributes some dev servers put on elements, naming the file (and `line:column`) that
 * wrote them. Read when React has no source for the element.
 */
const SOURCE_ATTRIBUTES = [
  // Astro, for elements written in .astro files; the column is where the opening tag ends.
  { file: 'data-astro-source-file', loc: 'data-astro-source-loc' },
]
/** How many ancestors up the nearest element with source attributes may be. */
const SOURCE_ANCESTORS = 10
/** Bounds the walk from the picked element to the document. */
const MAX_LINEAGE = 64
const MAX_FILE_STACK = 5
/** Reading noted sources only looks at the page; it can be stuck in a script of its own. */
const NOTES_TIMEOUT_MS = 1000

/**
 * The only part of extraction that runs as page JavaScript: React's fiber data is
 * reachable nowhere else. Everything it returns is untrusted and validated in main.
 * Plain JS string so bundling can't inject helpers that don't exist in the page.
 * `wait`: give React time to reach the element when the page is still hydrating. `said`: what the
 * element said before its text was edited in the page.
 */
export const REACT_INFO = `async function (wait, said) {
  const el = this
  const keyOf = (node) => Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'))
  const fiberKey = () => keyOf(el)
  // Whether the element is in HTML React was handed (dangerouslySetInnerHTML) or that a script
  // drew, so no fiber will come. React gives an element its fiber after everything inside it,
  // and a boundary still to hydrate is a child, so an element with a fiber and no child holds
  // nothing of React's. Another root in between may still be hydrating, or be started soon
  // after the page loads, with nothing to show for it until then.
  const foreign = () => {
    const page = performance.getEntriesByType('navigation')[0]
    if (!page || !page.loadEventEnd || performance.now() - page.loadEventEnd < 3000) return false
    for (let node = el.parentElement; node; node = node.parentElement) {
      if (node._reactRootContainer || Object.keys(node).some((k) => k.startsWith('__reactContainer'))) return false
      const fiber = node[keyOf(node)]
      // Either of the two copies React keeps may be the stale one.
      if (fiber) return !fiber.child && !(fiber.alternate && fiber.alternate.child)
    }
    return false
  }
  // Server-rendered React pages are clickable before hydration attaches fibers.
  const ssr = self.__next_f || self.__NEXT_DATA__ || self.__reactRouterContext || self.__remixContext
  for (let i = 0; wait && ssr && !fiberKey() && !foreign() && i < 30; i++) await new Promise((r) => setTimeout(r, 100))

  const path = []
  for (let node = el; node && node.nodeType === 1 && path.length < 6; node = node.parentElement) {
    let part = node.localName
    if (node.id) { path.unshift(part + '#' + CSS.escape(node.id)); break }
    const parent = node.parentElement
    if (parent) {
      const siblings = Array.from(parent.children).filter((c) => c.localName === node.localName)
      if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')'
    }
    path.unshift(part)
  }

  // React keeps two copies of a fiber, and the element points to the one it was made with. The
  // ones on the page are found from the root down: the fiber's, then those around it.
  const onPage = (fiber) => {
    const up = []
    for (let f = fiber; f && up.length < 5000; f = f.return) up.push(f)
    const root = up.pop()
    const path = [(root.stateNode && root.stateNode.current) || root]
    for (let steps = 0; up.length; ) {
      const f = up.pop()
      let now = path[path.length - 1].child
      while (now && now !== f && now !== f.alternate && steps++ < 200000) now = now.sibling
      if (!now || steps >= 200000) return [fiber]
      path.push(now)
    }
    return path.reverse()
  }
  // Goes through the elements a fiber holds as its children (\`deep\`: and theirs) until one will do.
  const heldBy = (fiber, deep, will) => {
    const all = fiber && fiber.memoizedProps
    const seen = all ? [Array.isArray(all) || all.$$typeof ? all : all.children] : []
    for (let i = 0; i < seen.length && i < 20000; i++) {
      const node = seen[i]
      if (Array.isArray(node)) for (const child of node.slice(0, 20000)) seen.push(child)
      else if (node && node.props && will(node)) return node
      else if (node && node.props && deep) seen.push(node.props.children)
    }
  }
  const lookOf = (fiber) => {
    const all = fiber.memoizedProps || {}
    const names = Object.keys(all).filter((name) => name !== 'children' && name !== 'ref')
    const props = {}
    for (const name of names) props[name] = typeof all[name] === 'string' ? all[name] : null
    const text = typeof all.children === 'string' ? all.children : null
    return names.length < 100 && JSON.stringify([props, text]).length < 20000 ? { tag: fiber.type, props, text } : null
  }
  const codeOf = (fn) => Function.prototype.toString.call(fn)
  // The component that drew it, and those around that: a function one gives to another (\`children\`,
  // \`renderItem\`) is in its own code.
  const drawersOf = (f) => {
    const all = []
    for (let o = f._debugOwner, left = 200000; o && typeof o.tag === 'number' && all.length < 4; o = o._debugOwner) {
      let type = onPage(o)[0].type
      for (let i = 0; i < 3 && type && typeof type === 'object'; i++) type = type.render || type.type
      if (typeof type !== 'function' || (left -= codeOf(type).length) <= 0) break
      if (!all.includes(type)) all.push(type)
    }
    return all
  }
  const placeOf = (at, type) => ({ line: at.lineNumber, column: at.columnNumber, tag: typeof type === 'string' ? type : null })

  // Whether \`debugStack\` or \`debugSource\` is where the element was written, and where if not.
  const factsOf = (f, own) => {
    const path = onPage(f)
    const now = path[0]
    const other = now.alternate
    // Drawing an element again in place, React can keep the place of an earlier drawing. The
    // one the parent holds has that of the last; what a component returns isn't held anywhere.
    const last = heldBy(path[1], false, (node) => node.props === now.memoizedProps)
    if (last && last._debugStack) debugStack = last._debugStack.stack
    // React 18 gives the last one's to one of its two copies.
    const at = last && last._source ? [last._source] : [now, other].map((copy) => copy && copy._debugSource).filter(Boolean)
    const near = []
    if (at.length) {
      debugSource = at[0]
      const add = (node) => { if (node._source && node._source.fileName === at[0].fileName) near.push(placeOf(node._source, node.type)); return near.length >= 40 }
      for (let i = 0; i < 12 && near.length < 40; i++) heldBy(path[i], true, add)
    }
    const names = debugSource ? debugSource.fileName + ' ' + encodeURI(debugSource.fileName) : debugStack
    drawnBy = drawersOf(f)
    const [code = null, ...around] = drawnBy.map(codeOf)
    const scripts = performance.getEntriesByType('resource').filter(({ name }) => names.includes(name.split(/[?#]/)[0].split('/').pop() || ' ')).slice(-50)
    return {
      since: performance.timeOrigin,
      scripts: scripts.map(({ name, startTime, decodedBodySize }) => ({ url: name, at: performance.timeOrigin + startTime, size: decodedBodySize })),
      code,
      around,
      last: !!last || (path.length > 1 && !other),
      look: own ? lookOf(now) : null,
      places: at.map((one) => placeOf(one, now.type)),
      near,
    }
  }
  // Drawing an element again in place, React keeps the stack of its first drawing. A server
  // component's code has moved on by then (an edit is what drew it again), so its stack is the
  // one of the element the parent holds now. Not found there, it has none: a wrong line is worse.
  const stackNow = (f, props) => {
    if (f !== el[keyOf(el)] || !f.alternate) return f._debugStack.stack
    const seen = []
    for (const parent of [f.return, f.return && f.return.alternate, f.alternate.return]) {
      const held = parent && parent.memoizedProps
      if (held) seen.push(Array.isArray(held) || held.$$typeof ? held : held.children)
    }
    for (let i = 0; i < seen.length && i < 20000; i++) {
      const node = seen[i]
      if (!node || typeof node !== 'object') continue
      if (Array.isArray(node)) { for (const child of node) seen.push(child) }
      else if (node._payload) seen.push(node._payload.value)
      else if (node.props === props) return node._debugStack && node._debugStack.stack
    }
    return null
  }

  // Vue: goes through what a component last drew (what an element itself has can be older).
  const vnodeOf = (component, will) => {
    const seen = [component.subTree]
    for (let i = 0; i < seen.length && i < 20000; i++) {
      const vnode = seen[i]
      if (will(vnode)) return vnode
      const inside = vnode.ssContent ? [vnode.ssContent, vnode.ssFallback] : vnode.children
      if (Array.isArray(inside)) for (const child of inside) if (child && typeof child === 'object') seen.push(child)
    }
  }
  // A big part of a template that never changes is one of them, drawn as HTML from \`el\` to \`anchor\`.
  const isHtmlWith = (node) => ({ type, children, el: first, anchor }) => {
    if (typeof type !== 'symbol' || typeof children !== 'string' || !anchor) return false
    for (let at = first; at; at = at === anchor ? null : at.nextSibling) if (at.contains(node)) return true
  }
  const vueLook = ({ type, props, children }) => {
    // One text can come in a list.
    const all = { ...props, children: Array.isArray(children) && children.length === 1 && typeof children[0].type === 'symbol' ? children[0].children : children }
    for (const name in all) if (/^(?:on|key$|ref$|ref_|textContent$|innerHTML$)/.test(name)) delete all[name]
    const look = lookOf({ type, memoizedProps: all })
    // What a component is given by whoever uses it lands on its outermost element.
    const given = []
    for (let c = el.__vueParentComponent; c && c.subTree.el === el && given.length < 50; c = c.parent) given.push(...Object.keys(c.attrs))
    return look && { ...look, given }
  }
  // It names the file of the component whose template has the element, also when that's handed to
  // another's slot. For a package's component it's the one that uses it.
  const drawnByVue = () => {
    let node = el
    while (node && !node.__vueParentComponent) node = node.parentElement
    if (!node) return
    const inHtml = node !== el && vnodeOf(node.__vueParentComponent, isHtmlWith(el))
    const vnode = inHtml || vnodeOf(node.__vueParentComponent, (own) => own.el === node && typeof own.type === 'string')
    const look = () => {
      if (node === el) return vueLook(vnode)
      const props = Object.fromEntries(Array.from(el.attributes, ({ name, value }) => [name, value]))
      const [text, more] = el.childNodes
      return lookOf({ type: el.localName, memoizedProps: { ...props, children: text && !more && (said || text.data) } })
    }
    const packaged = ({ __file: file }) => typeof file !== 'string' || /[\\\\/]node_modules[\\\\/]/.test(file)
    let owner = (vnode && vnode.ctx) || node.__vueParentComponent
    for (let steps = 0; owner && steps < 50 && componentStack.length < 6; steps++) {
      const { type, render, vnode: { ctx }, parent } = owner
      if (!packaged(type)) {
        const file = type.__file.split(/[\\\\/]/).pop()
        componentStack.push(type.__name || type.name || file.replace(/\\.\\w+$/, ''))
        if (!vueFile) {
          vueFile = type.__file
          const isIts = (url) => [file, encodeURI(file)].some((name) => url.split('?')[0].endsWith('/' + name)) && !/[?&](?:type|macro)=/.test(url)
          const scripts = performance.getEntriesByType('resource').filter(({ name }) => isIts(name)).slice(-50)
          facts = {
            since: performance.timeOrigin,
            scripts: scripts.map(({ name, startTime }) => ({ url: name, at: performance.timeOrigin + startTime })),
            code: Function.prototype.toString.call(render),
            last: true,
            look: !steps && vnode && vnode.ctx && (inHtml || node === el) ? look() : null,
            places: [],
            near: [],
          }
        }
      }
      owner = ctx || parent
    }
  }

  const internal = /^(InnerLayoutRouter|OuterLayoutRouter|RedirectErrorBoundary|RedirectBoundary|HTTPAccessFallback.*|HTTPAccessErrorBoundary|LoadingBoundary|ErrorBoundary.*|InnerScrollAndFocusHandler|ScrollAndFocusHandler|RenderFromTemplateContext|Router|AppRouter|HotReload|ReactDevOverlay|ServerRoot|Root|DevRootHTTPAccessFallbackBoundary|AppDevOverlay.*|ClientPageRoot|ClientSegmentRoot|SegmentViewNode|SegmentStateProvider|SegmentBoundaryTriggerNode|SegmentTrieNode|MetadataBoundary|ViewportBoundary|OutletBoundary|__next_.*|Suspense|StrictMode|Fragment)$/
  const key = fiberKey()
  const componentStack = []
  let debugStack = null
  let servedStack = null
  let drawn = null
  let debugSource = null
  let facts = null
  let drawnBy = []
  let vueFile = null
  if (!key) try { drawnByVue() } catch {}
  if (key) {
    const fiber = el[key]
    for (let f = fiber, steps = 0; f && !debugStack && !debugSource && steps < 50; f = f._debugOwner || null, steps++) {
      if (f._debugStack && typeof f._debugStack.stack === 'string') debugStack = f._debugStack.stack
      if (debugStack && debugStack.includes('://React/')) {
        try {
          // As React drew it: the page may show other text by now, in the middle of an edit in place.
          const props = el[Object.keys(el).find((k) => k.startsWith('__reactProps$'))]
          const string = (value) => typeof value === 'string' ? value : null
          drawn = { id: string(props.id), className: string(props.className), text: string(props.children) }
          servedStack = stackNow(f, props)
        } catch {}
      }
      if (f._debugSource) debugSource = f._debugSource
      try { if (debugStack || debugSource) facts = factsOf(f, f === fiber) } catch {}
    }
    // Owner chain = who rendered this (skips providers and pass-through wrappers).
    // Owners are fibers, or plain { name, env, owner } records for server components.
    const nameOf = (node) => {
      if (typeof node.name === 'string' && node.type === undefined) return node.name
      const type = node.type
      if (typeof type === 'function') return type.displayName || type.name
      if (type && typeof type === 'object' && !type._context && String(type.$$typeof) !== 'Symbol(react.context)') {
        return type.displayName || (type.render && (type.render.displayName || type.render.name)) || (type.type && (type.type.displayName || type.type.name))
      }
      return null
    }
    for (let o = fiber._debugOwner, steps = 0; o && componentStack.length < 6 && steps < 50; o = o._debugOwner || o.owner || null, steps++) {
      const name = nameOf(o)
      if (name && !internal.test(name) && componentStack[componentStack.length - 1] !== name) componentStack.push(name)
    }
  }
  if (debugSource) debugSource = { fileName: debugSource.fileName, lineNumber: debugSource.lineNumber, columnNumber: debugSource.columnNumber }
  return { selector: path.join(' > '), componentStack, debugStack, debugSource, servedStack, drawn, vueFile, facts, drawnBy }
}`

/**
 * The nearest component around the element, for the label while picking: what a designer
 * calls it. Cheap and synchronous (it runs per element hovered); untrusted, like REACT_INFO.
 */
const HOVER_NAME = `function () {
  const key = Object.keys(this).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'))
  if (!key) return null
  const internal = /^(Inner|Outer)?LayoutRouter$|Boundary|Router|HotReload|Root$|Segment|Provider$|Context$|^Suspense$|^StrictMode$|^Fragment$|^__next/
  for (let f = this[key].return, steps = 0; f && steps < 40; f = f.return, steps++) {
    const t = f.type
    const name = typeof t === 'function' ? t.displayName || t.name : t && typeof t === 'object' ? t.displayName || (t.render && (t.render.displayName || t.render.name)) || (t.type && (t.type.displayName || t.type.name)) : null
    if (name && !internal.test(name)) return name
  }
  return null
}`

/**
 * The smallest element, from this one up, whose box holds all of the area (x, y, width,
 * height in the viewport); null when only the body or the document does. Untrusted: it only
 * chooses which element main then describes over the protocol.
 */
const CONTAINER = `function (x, y, width, height) {
  for (let el = this; el && el.nodeType === 1; el = el.parentElement) {
    if (el === document.body || el === document.documentElement) return null
    const r = el.getBoundingClientRect()
    if (r.left <= x + 1 && r.top <= y + 1 && r.right >= x + width - 1 && r.bottom >= y + height - 1) return el
  }
  return null
}`

/**
 * The element generated content belongs to: a CSSPseudoElement (`::before`, `::after`,
 * `::marker`) names it, and `::first-letter` comes as a plain Element whose parent it is.
 * Untrusted, like CONTAINER.
 */
const ORIGINATING_ELEMENT = 'function () { return this.element ?? this.parentElement ?? null }'

/**
 * Page JavaScript for PAINT_FACTS and DRAWN_INSIDE: `factsOf(el, x, y, names)`, what the
 * element paints at (x, y) in the viewport, for `paintsNothing`: the computed styles `names`
 * (PAINT_STYLES), whether it or an element around it is hidden or at opacity: 0, what it is,
 * and whether the point is over its own text. Text in a frame inside the page counts as under
 * the pointer, as its rects aren't the page's.
 */
const FACTS_OF = `function factsOf(el, x, y, names) {
  const computed = getComputedStyle(el)
  const style = {}
  for (const name of names) style[name] = computed.getPropertyValue(name)
  let overText = false
  let seen = 0
  for (const child of el.childNodes) {
    if (overText) break
    if (++seen > 500) { overText = true; break }
    if (child.nodeType !== Node.TEXT_NODE || !child.data.trim()) continue
    if (window !== window.top) { overText = true; break }
    const range = document.createRange()
    range.selectNodeContents(child)
    for (const rect of range.getClientRects()) {
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) overText = true
    }
  }
  return {
    style,
    invisible: !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
    tag: el.localName,
    svg: el instanceof SVGElement,
    overText,
  }
}`

/**
 * What the element paints where the pointer is (FACTS_OF). Untrusted: whichever way it
 * answers, the pick is an element the protocol finds under the pointer.
 */
const PAINT_FACTS = `function (x, y, names) {
  ${FACTS_OF}
  return this instanceof Element ? factsOf(this, x, y, names) : null
}`

/** The most children UNDER looks at, and so the most elements it finds. */
const UNDER_MAX = 500

/**
 * Page JavaScript for DRAWN_INSIDE and UNDER_AT: `under(from, x, y)`, the elements inside
 * `from` with pointer-events: none whose box holds (x, y) in the viewport, topmost first. It
 * goes down only through such elements. The order is a rough paint order: an element's
 * children are drawn over it and later siblings over earlier ones, though z-index and
 * positioning can change that. display: contents has no box, so its children stand in for
 * it; an SVG's shapes are its own, so it isn't gone into. It looks at UNDER_MAX children at
 * most, keeping the elements it was inside when it stopped; none in a frame inside the page,
 * whose rects aren't the page's.
 */
const UNDER = `function under(from, x, y) {
  const found = []
  if (window !== window.top) return found
  let seen = 0
  const holds = (rects) => {
    for (const r of rects) {
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true
    }
    return false
  }
  const visit = (el) => {
    for (let kid = el.lastElementChild; kid; kid = kid.previousElementSibling) {
      if (++seen > ${UNDER_MAX}) return false
      const rects = kid.getClientRects()
      if (rects.length === 0) {
        if (getComputedStyle(kid).display === 'contents' && !visit(kid)) return false
        continue
      }
      if (!holds(rects) || getComputedStyle(kid).pointerEvents !== 'none') continue
      const whole = kid instanceof SVGElement || visit(kid)
      found.push(kid)
      if (!whole) return false
    }
    return true
  }
  if (!(from instanceof SVGElement)) visit(from)
  return found
}`

/**
 * FACTS_OF for each element `under` the pointer inside this one, topmost first, for
 * `topmostDrawn`. Untrusted, like UNDER_AT.
 */
const DRAWN_INSIDE = `function (x, y, names) {
  ${FACTS_OF}
  ${UNDER}
  return this instanceof Element ? under(this, x, y).map((el) => factsOf(el, x, y, names)) : []
}`

/**
 * The element `under` the pointer at `index` inside this one, as DRAWN_INSIDE found it; null
 * when there's none. Untrusted: main checks over the protocol that its box holds the point.
 */
const UNDER_AT = `function (x, y, index) {
  ${UNDER}
  return this instanceof Element ? (under(this, x, y)[index] ?? null) : null
}`

/**
 * The words a person can see in the element, each text's run of them, for Voice mode's
 * hints: never a form field's value (nor anything in a password field, which is one), nor
 * what's hidden. Untrusted: main keeps short runs of plain text (shared/voice.ts `hintWords`).
 */
const VISIBLE_WORDS = `function () {
  const FIELD = 'input, textarea, select, option, optgroup, datalist, [contenteditable]:not([contenteditable="false"])'
  const words = []
  if (!(this instanceof Element) || this.closest(FIELD)) return words
  const walker = document.createTreeWalker(this, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(), seen = 0; node && seen < 500 && words.length < 8; node = walker.nextNode(), seen++) {
    const parent = node.parentElement
    if (!parent || parent.closest(FIELD + ', script, style, noscript, template')) continue
    if (!parent.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) continue
    const text = node.data.replace(/\\s+/g, ' ').trim()
    if (text && text.length <= 60 && !words.includes(text)) words.push(text)
  }
  return words
}`
/** How long the microphone waits for them */
const VISIBLE_WORDS_MS = 300

/**
 * Background layers from the element up to documentElement for WCAG contrast calculation.
 * Untrusted page data: parsed and validated in main before computing contrast.
 */
const BACKGROUND_LAYERS = `function () {
  const layers = []
  for (let el = this; el && el.nodeType === 1 && layers.length < 32; el = el.parentElement) {
    const s = getComputedStyle(el)
    layers.push({
      backgroundColor: s.backgroundColor || '',
      hasBackgroundImage: Boolean(s.backgroundImage && s.backgroundImage !== 'none'),
      opacity: Number.parseFloat(s.opacity || '1'),
    })
  }
  const rootScheme = document.documentElement ? getComputedStyle(document.documentElement).colorScheme || '' : ''
  return { layers, rootScheme }
}`

interface ReactInfo {
  selector: string
  componentStack: string[]
  debugStack: string | null
  debugSource: { fileName: string; lineNumber: number; columnNumber?: number } | null
  /** The .vue file of the component that drew it, when Vue did */
  vueFile: string | null
  facts: PlaceFacts | null
  /** For what a server component drew: the stack of its last drawing (`debugStack`: its first) */
  servedStack: string | null
  drawn: Omit<DrawnElement, 'tag'> | null
}

/** A node the protocol reported while pushing a path to the frontend. */
interface LineageNode {
  parentId: number | undefined
  tag: SourceTag | null
}

interface InspectorEvents {
  /** The debugger session closed; what it set up, such as emulation, went with it. */
  detach: []
  /**
   * The page may not have the emulation last sent any more (a capture cut short, a new
   * document): whatever emulates its viewport (viewport.ts) sends it again.
   */
  emulationLost: []
}

/**
 * What code running inside `Inspector.exclusive` may use. These skip the lock; the
 * public equivalents would wait for it and deadlock.
 */
/** A state preview_inspect can force on an element to read its styles in it. */
export type ForcedState = 'hover' | 'focus' | 'active'

/** The longest a forced state's transitions are waited for. */
const STATE_SETTLE_MAX_MS = 1000

/**
 * How long transitions take to finish, in ms: the longest duration plus its delay, from the
 * computed `transition-duration` and `transition-delay` lists ("0.2s, 300ms").
 */
export function transitionTime(durations = '', delays = '') {
  const times = (list: string) =>
    list.split(',').map((part) => {
      const value = Number.parseFloat(part)
      return Number.isFinite(value) ? value * (part.trim().endsWith('ms') ? 1 : 1000) : 0
    })
  const delay = times(delays)
  const longest = Math.max(
    0,
    ...times(durations).map((ms, i) => ms + (delay[i % delay.length] ?? 0)),
  )
  return longest > 0 ? Math.min(STATE_SETTLE_MAX_MS, longest + 50) : 0
}

/** Splits a computed list on its commas, not those inside a function (cubic-bezier(…)). */
const listItems = (value = '') => value.split(/,(?![^(]*\))/).map((item) => item.trim())

const SIDES = ['top', 'right', 'bottom', 'left']
/** The computed styles that say whether an element paints anything (`paintsNothing`). */
const PAINT_STYLES = [
  'pointer-events',
  'background-color',
  'background-image',
  ...SIDES.flatMap((side) => ['style', 'width', 'color'].map((part) => `border-${side}-${part}`)),
  'outline-style',
  'outline-width',
  'outline-color',
  'box-shadow',
  'backdrop-filter',
]
/** Elements that draw their own content over all of their box: an image, a field, a canvas. */
const REPLACED = new Set([
  'img',
  'video',
  'audio',
  'canvas',
  'iframe',
  'embed',
  'object',
  'input',
  'textarea',
  'select',
  'progress',
  'meter',
])

/**
 * Whether an element a hit test found with `pointer-events: none` paints nothing where the
 * pointer is (`facts` from PAINT_FACTS): an empty layer, such as a toast library's
 * full-viewport container, or one nobody can see, hidden or at opacity: 0. A pick passes
 * through such a layer (`topmostDrawn`). Anything it draws there keeps the pick on it, as on
 * a disabled button: its own text, an image, icon or field, a background, border, outline,
 * shadow or backdrop filter. Page data: anything unexpected counts as drawn.
 */
export function paintsNothing(facts: unknown): boolean {
  const checked = checkedFacts(facts)
  return checked !== null && checked.value('pointer-events') === 'none' && !draws(checked)
}

/**
 * Which of the elements DRAWN_INSIDE found under the pointer, inside what a click there
 * reaches, is picked when a pick passes through an empty layer (`found`, their facts, topmost
 * first): the first with `pointer-events: none` that draws there by `paintsNothing`'s test,
 * as a disabled button or the icon in a button would be with no layer over it. -1 for none,
 * which picks what the click reaches. Page data: an entry that isn't facts draws nothing.
 */
export function topmostDrawn(found: unknown): number {
  if (!Array.isArray(found) || found.length > UNDER_MAX) return -1
  return found.findIndex((facts) => {
    const checked = checkedFacts(facts)
    return checked !== null && checked.value('pointer-events') === 'none' && draws(checked)
  })
}

type PaintFacts = NonNullable<ReturnType<typeof checkedFacts>>

/** FACTS_OF's answer, checked; null when it isn't one. */
function checkedFacts(facts: unknown) {
  if (!facts || typeof facts !== 'object') return null
  const { style, invisible, tag, svg, overText } = facts as Record<string, unknown>
  if (!style || typeof style !== 'object') return null
  const styles = style as Record<string, unknown>
  if (!PAINT_STYLES.every((name) => typeof styles[name] === 'string')) return null
  if (typeof invisible !== 'boolean' || typeof svg !== 'boolean' || typeof overText !== 'boolean')
    return null
  if (typeof tag !== 'string') return null
  const value = (name: string) => (styles[name] as string).trim().toLowerCase()
  return { value, invisible, tag, svg, overText }
}

/** Whether the element draws anything where the pointer is (`paintsNothing`). */
function draws({ value, invisible, tag, svg, overText }: PaintFacts) {
  if (invisible) return false
  if (svg || overText || REPLACED.has(tag)) return true
  if (!clear(value('background-color')) || value('background-image') !== 'none') return true
  const drawn = (prefix: string) =>
    !['none', 'hidden'].includes(value(`${prefix}-style`)) &&
    Number.parseFloat(value(`${prefix}-width`)) > 0 &&
    !clear(value(`${prefix}-color`))
  if (SIDES.some((side) => drawn(`border-${side}`)) || drawn('outline')) return true
  const shadow = value('box-shadow')
  if (shadow !== 'none' && listItems(shadow).some(shadowShows)) return true
  return value('backdrop-filter') !== 'none'
}

/** Whether a computed color is fully transparent: `rgba(0, 0, 0, 0)`, `oklch(… / 0)`. */
function clear(color: string) {
  if (color === 'transparent') return true
  const args = /^[a-z-]+\((.*)\)$/.exec(color)?.[1]
  if (args === undefined) return false
  // The alpha follows a slash, or is the fourth of rgba(r, g, b, a)'s commas.
  const slash = args.lastIndexOf('/')
  const commas = args.split(',')
  const alpha = slash >= 0 ? args.slice(slash + 1) : commas.length === 4 ? commas[3] : null
  return alpha !== null && Number.parseFloat(alpha) === 0
}

/** Whether one shadow of a computed `box-shadow` ("rgba(0, 0, 0, 0.1) 0px 1px 3px 0px") shows. */
function shadowShows(shadow: string) {
  const color = /[a-z-]+\([^)]*\)|transparent/.exec(shadow)?.[0] ?? ''
  if (clear(color)) return false
  // With no offset, blur or spread there's none of it to see, inset or not.
  const lengths = shadow.replace(color, ' ').match(/-?\d*\.?\d+/g) ?? []
  return lengths.length === 0 || lengths.some((length) => Number(length) !== 0)
}

/**
 * The shorthands STYLE_KEYS reads that the protocol only gives as longhands: `outline` (when
 * there is one) and `transition` (when anything transitions), as "color style width" and
 * "property duration easing delay, …"; and `white-space`, when spaces or line breaks show.
 */
function foldShorthands(computed: Map<string, string>) {
  const kept = WHITE_SPACE[computed.get('white-space-collapse') ?? '']
  if (!computed.has('white-space') && kept)
    computed.set(
      'white-space',
      kept === 'pre-wrap' && computed.get('text-wrap-mode') === 'nowrap' ? 'pre' : kept,
    )
  const outline = computed.get('outline-style')
  if (!computed.has('outline') && outline && outline !== 'none')
    computed.set(
      'outline',
      `${computed.get('outline-color') ?? ''} ${outline} ${computed.get('outline-width') ?? ''}`.trim(),
    )
  const durations = listItems(computed.get('transition-duration'))
  if (computed.has('transition') || !durations.some((duration) => Number.parseFloat(duration) > 0))
    return
  const properties = listItems(computed.get('transition-property'))
  const easings = listItems(computed.get('transition-timing-function'))
  const delays = listItems(computed.get('transition-delay'))
  computed.set(
    'transition',
    properties
      .map((property, i) =>
        [
          property,
          durations[i % durations.length],
          easings[i % easings.length],
          delays[i % delays.length],
        ].join(' '),
      )
      .join(', '),
  )
}

export interface InspectorSession {
  /** backendNodeId of the first element matching `selector` */
  querySelector(selector: string): Promise<number>
  /** Hides our highlight while `fn` runs, then shows whatever highlight is current. */
  withoutHighlight<T>(fn: () => Promise<T>): Promise<T>
}

/** How long the CSS domain stays on after the last read of an element's styles. */
const CSS_IDLE_MS = 3000

/** How long a highlight stays up: meanwhile Chromium redraws the whole page with every frame. */
export const HIGHLIGHT_MS = 4000

/** Finding, highlighting and reading elements over the Chrome DevTools Protocol. */
export class Inspector extends EventEmitter<InspectorEvents> {
  /** How far the page has come: all there but for parts that may never load, say */
  readonly arrival: PageArrival
  private readonly dbg
  /** Settles when the last queued exclusive section has finished. */
  private lockTail: Promise<void> = Promise.resolve()
  /** Node shown by `highlight`, so a screenshot can hide it and put it back. */
  private highlighted: number | null = null
  /** Bumped by every highlight change; a queued highlight that's been superseded is dropped. */
  private highlightToken = 0
  /** `highlightToken` once that highlight is up; behind it, one is on its way or there's none. */
  private drawnToken = -1
  /** Takes the highlight down after HIGHLIGHT_MS (`restHighlight`) */
  private highlightRest: NodeJS.Timeout | null = null
  private highlightHeld = false
  private readonly session: InspectorSession = {
    querySelector: (selector) => this.findNode(selector),
    withoutHighlight: (fn) => this.withoutHighlight(fn),
  }

  /**
   * `viewScale` is how large the page is drawn in its view, 1 or less (device frames, see
   * viewport.ts): page coordinates times it are the view's.
   */
  constructor(
    private readonly wc: WebContents,
    private readonly viewScale: () => number,
  ) {
    super()
    this.dbg = wc.debugger
    this.dbg.on('detach', () => this.emit('detach'))
    // What the session had on goes with it. Put back later, as the page itself may be going.
    this.dbg.on('detach', () => {
      this.noting = null
      setImmediate(() => {
        if (this.wantsNotes && !this.wc.isDestroyed()) this.takeNotes(this.wantsNotes)
      })
    })
    wc.on('did-navigate', this.onNavigated)
    wc.on('did-start-navigation', this.onLeaving)
    this.arrival = new PageArrival(
      wc,
      () => ownScriptsCame(this),
      () => this.whileDrawing(!onScreen(wc), () => drawnAgain(this)),
    )
  }

  /** A new document: put the viewport back, whatever a capture under the last one left. */
  private readonly onNavigated = () => this.emit('emulationLost')

  /**
   * Locked so it can't land in the middle of an agent screenshot. `isCurrent` is checked
   * once the lock is held, for callers whose reason to highlight can lapse meanwhile.
   * It goes by itself after HIGHLIGHT_MS, unless held (`holdHighlight`).
   */
  async highlight(backendNodeId: number, isCurrent: () => boolean = () => true) {
    await this.replaceHighlight(async (token) => {
      if (isCurrent()) await this.showHighlight(backendNodeId, token)
    })
  }

  /**
   * Highlights part of the page (page coordinates, CSS pixels) where it is now, for a picked
   * area. It stays put in the viewport until it goes, as `highlight`'s does.
   */
  async highlightArea(area: Rect) {
    await this.replaceHighlight(async (token) => {
      await this.ready()
      const scroll = await this.scroll()
      if (token !== this.highlightToken) return
      const { r, g, b } = accent()
      await this.cmd('Overlay.highlightRect', {
        x: Math.round(area.x - scroll.x),
        y: Math.round(area.y - scroll.y),
        width: Math.round(area.width),
        height: Math.round(area.height),
        color: { r, g, b, a: 0.12 },
        outlineColor: { r, g, b, a: 1 },
      })
      // Not a node, so a screenshot can't put it back; it's only shown while hovered.
      if (token === this.highlightToken) this.highlighted = null
    })
  }

  async clearHighlight() {
    this.dropHighlight()
    this.highlighted = null
    await this.hideOverlay()
  }

  /** Held, a highlight stays up (the pointer is on its pick); let go, it has HIGHLIGHT_MS. */
  holdHighlight(held: boolean) {
    if (held === this.highlightHeld) return
    this.highlightHeld = held
    this.restHighlight()
  }

  /** Runs `draw` once the lock is held, unless another highlight, or none, is wanted by then. */
  private async replaceHighlight(draw: (token: number) => Promise<void>) {
    const token = this.dropHighlight()
    await this.exclusive(async () => {
      if (token !== this.highlightToken) return
      try {
        await draw(token)
      } finally {
        // Also when it couldn't be drawn: the one before is still up then.
        if (token === this.highlightToken) {
          this.drawnToken = token
          this.restHighlight()
        }
      }
    })
  }

  /** Supersedes the current highlight, drawn or on its way, and its timer. */
  private dropHighlight() {
    if (this.highlightRest) clearTimeout(this.highlightRest)
    this.highlightRest = null
    return ++this.highlightToken
  }

  private restHighlight() {
    if (this.highlightRest) clearTimeout(this.highlightRest)
    this.highlightRest = null
    if (this.highlightHeld || this.drawnToken !== this.highlightToken) return
    this.highlightRest = setTimeout(() => void this.clearHighlight(), HIGHLIGHT_MS)
  }

  /**
   * Runs `fn` alone among everything that uses node ids or reads layout: `DOM.getDocument`
   * invalidates every node id handed out before it, and an agent screenshot and a device
   * frame (viewport.ts) change the emulated viewport, which a concurrent pick or inspection
   * would otherwise read.
   */
  exclusive<T>(fn: (session: InspectorSession) => Promise<T>): Promise<T> {
    const run = this.lockTail.then(() => fn(this.session))
    this.lockTail = run.then(this.releaseNodes, this.releaseNodes)
    return run
  }

  /** The page's nodes have ids: `DOM.getDocument` was asked, which every other id needs first. */
  private nodesHeld = false

  /**
   * Lets go of the node ids an exclusive section asked for. Until then, or the next page,
   * Chromium reports every change around those nodes, a full core of work on a page that
   * animates. backendNodeIds and the highlight outlive it.
   */
  private readonly releaseNodes = () => {
    if (!this.nodesHeld) return
    this.nodesHeld = false
    if (!this.dbg.isAttached()) return
    // Sent together and not waited for: the page takes commands in order, so none finds DOM off.
    void this.cmd('DOM.disable').catch(() => undefined)
    void this.cmd('DOM.enable').catch(() => undefined)
  }

  /** backendNodeId of the first element matching `selector`. */
  querySelector(selector: string) {
    return this.exclusive((session) => session.querySelector(selector))
  }

  /**
   * DOM facts come from protocol commands, which page scripts can't intercept,
   * so the picked element's HTML and styles reflect the real node. A null `projectRoot` (a
   * website, not the user's app) looks for no source files.
   */
  async inspect(
    backendNodeId: number,
    projectRoot: string | null,
    devOrigin: string | null,
    options: {
      screenshot?: boolean
      remote?: boolean
      allowedOrigin?: string
      /** The app is at a name of its own (`ResolveOptions.read`) */
      read?: ReadFromApp
      /** false: read what React has now, for an element already waited for */
      waitForReact?: boolean
      /** A monorepo's root, when `projectRoot` is the app's folder */
      repoRoot?: string
      /** false: not by asking the app's server (`resolveServed`) */
      served?: boolean
      /** Takes out of its HTML what mustn't show, before any of it is cut short */
      redact?: (html: string) => string
      /** The words the element had before they were edited in the page */
      said?: string
    } = {},
  ): Promise<ElementContext> {
    await this.ready()
    // Page JavaScript that may wait for hydration; it holds no node ids, so it runs unlocked.
    const pendingReact = this.reactInfo(backendNodeId, options.waitForReact !== false, options.said)
    const { described, outer, rect, viewport, styles, lineage, shot } = await this.exclusive(
      async () => {
        const [described, outer, rect, viewport, { styles, lineage }] = await Promise.all([
          this.cmd<{ node: { localName: string; attributes?: string[] } }>('DOM.describeNode', {
            backendNodeId,
          }),
          this.cmd<{ outerHTML: string }>('DOM.getOuterHTML', { backendNodeId }),
          this.boxRect(backendNodeId),
          this.viewport(),
          this.pushNode(backendNodeId).then(async ({ nodeId, lineage }) => ({
            styles: await this.computedStyles(nodeId),
            lineage,
          })),
        ])
        const shot = options.screenshot === false ? null : await this.capture(rect, viewport)
        return { described, outer, rect, viewport, styles, lineage, shot }
      },
    )
    const react = await pendingReact
    if (projectRoot !== null && !options.remote) await this.addNotedSources(backendNodeId, lineage)
    const near = lineage[0]?.seen?.near
    if (near && options.said !== undefined) near.text = options.said

    const attributes: Record<string, string> = {}
    const attrs = described.node.attributes ?? []
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      if (attrs[i].toLowerCase() === 'data-phx-loc') continue
      attributes[attrs[i]] = attrs[i + 1].slice(0, 300)
    }
    const rawHtml = options.redact?.(outer.outerHTML) ?? outer.outerHTML
    const html = cleanPickedHtml(rawHtml)
    const remote = options.remote === true
    const resolveSources = projectRoot !== null || remote
    const reactSource = resolveSources
      ? await locateSource(react, projectRoot, devOrigin, {
          remote,
          allowedOrigin: options.allowedOrigin,
          read: options.read,
          repoRoot: options.repoRoot,
          servedTag: options.served === false ? undefined : described.node.localName,
        })
      : null
    // What React didn't render, Svelte or Preact may have.
    const written =
      projectRoot === null || remote || reactSource || react?.componentStack.length
        ? null
        : await this.writtenSource(backendNodeId)
    const writtenSource =
      written && projectRoot !== null
        ? await locateWritten(written, projectRoot, options.said ?? textFromHtml(rawHtml))
        : null
    // Pages React didn't render (Astro) can still name their source in dev-mode attributes.
    const source =
      reactSource ??
      writtenSource ??
      (resolveSources ? await sourceFromAttributes(lineage, projectRoot, remote) : null)
    const reactStack = writtenSource
      ? fileStack(written?.files.map((file) => ({ file, loc: null })) ?? [])
      : (react?.componentStack ?? [])
    const componentStack =
      reactSource || reactStack.length > 0 || !resolveSources ? reactStack : fileStack(lineage)

    return {
      id: randomUUID(),
      url: this.wc.getURL(),
      viewport,
      tag: described.node.localName,
      selector: react?.selector || described.node.localName,
      text: textFromHtml(rawHtml).slice(0, 300),
      attributes,
      outerHTML: html.length > MAX_HTML ? `${html.slice(0, MAX_HTML)}…` : html,
      rect,
      styles,
      componentStack,
      source,
      screenshot: shot?.dataUrl ?? null,
      crop: shot?.crop ?? null,
    }
  }

  /**
   * Extra design-focused details for `preview_inspect`: winning CSS `var(--…)` tokens,
   * actual rendered platform fonts, and WCAG text contrast when the element has visible text.
   */
  async designDetails(
    backendNodeId: number,
    styles: Record<string, string>,
    hasText: boolean,
  ): Promise<{
    tokens?: Record<string, string>
    renderedFonts?: string[]
    contrast?: ContrastInfo
  }> {
    await this.ready()
    return this.exclusive(async () => {
      const { nodeId } = await this.pushNode(backendNodeId)
      const [matched, platformFonts, bgRaw] = await this.withCss(() =>
        Promise.all([
          this.cmd<MatchedStylesPayload>('CSS.getMatchedStylesForNode', { nodeId }).catch(
            () => null,
          ),
          this.cmd<{ fonts: PlatformFontUsage[] }>('CSS.getPlatformFontsForNode', { nodeId }).catch(
            () => null,
          ),
          hasText ? this.callOn(backendNodeId, BACKGROUND_LAYERS).catch(() => null) : null,
        ]),
      )
      const tokens = extractTokens(matched)
      const renderedFonts = formatRenderedFonts(platformFonts?.fonts)
      let contrast: ContrastInfo | undefined
      if (hasText && bgRaw && typeof bgRaw === 'object') {
        const record = bgRaw as { layers?: unknown; rootScheme?: unknown }
        const layers: BackgroundLayer[] = Array.isArray(record.layers)
          ? record.layers.flatMap((item) => {
              if (!item || typeof item !== 'object') return []
              const row = item as Record<string, unknown>
              if (typeof row.backgroundColor !== 'string') return []
              return [
                {
                  backgroundColor: row.backgroundColor,
                  hasBackgroundImage: row.hasBackgroundImage === true,
                  opacity: typeof row.opacity === 'number' ? row.opacity : 1,
                },
              ]
            })
          : []
        const rootScheme = typeof record.rootScheme === 'string' ? record.rootScheme : ''
        const fontSize = Number.parseFloat(styles['font-size'] ?? '16') || 16
        const fontWeight = Number.parseFloat(styles['font-weight'] ?? '400') || 400
        contrast =
          computeContrast(styles.color, layers, fontSize, fontWeight, rootScheme) ?? undefined
      }
      return {
        ...(tokens ? { tokens } : {}),
        ...(renderedFonts ? { renderedFonts } : {}),
        ...(contrast ? { contrast } : {}),
      }
    })
  }

  /** The script that takes notes, while it's in the page's (`takeNotes`) */
  private noting: Promise<string | null> | null = null
  private wantsNotes: string | null = null
  /** Until the script is in place, or can't be: a page asked for before then may go without. */
  notesOnTheWay: Promise<unknown> | null = null

  /**
   * From the next page on, runs `script` in Gui's own world before the page's scripts, or none
   * any more: it notes the source attributes the page takes off its elements (noted-source.ts),
   * or the texts it changes (served-text.ts). It only runs while the Page domain is on, and not
   * in the first page a view ever has (tab.ts gives each a blank one). Not awaited: before that
   * page there's no renderer to answer.
   */
  takeNotes(script: string | null) {
    const same = script === this.wantsNotes
    this.wantsNotes = script
    if ((same || !script) && (script !== null) === (this.noting !== null)) return
    const before = this.noting
    this.noting = null
    try {
      if (!this.dbg.isAttached()) this.dbg.attach('1.3')
    } catch {
      return // The page is gone.
    }
    // Async, as a page that's gone throws at once.
    const send = async <T>(method: string, params?: object) =>
      // guard-ok bounded-page-calls: nothing waits for these
      (await this.dbg.sendCommand(method, params)) as T
    if (script) {
      void send('Page.enable').catch(() => undefined)
      this.noting = send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
        source: script,
        worldName: NOTES_WORLD,
      }).then(
        ({ identifier }) => identifier,
        () => null,
      )
      const onTheWay = this.noting.then(() => {
        if (this.notesOnTheWay === onTheWay) this.notesOnTheWay = null
      })
      this.notesOnTheWay = onTheWay
    }
    void before?.then((identifier) => {
      if (identifier)
        void send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => undefined)
      if (!this.noting) void send('Page.disable').catch(() => undefined)
    })
  }

  /** Adds what was noted about the element and those around it to its `lineage`. */
  private async addNotedSources(backendNodeId: number, lineage: (SourceTag | null)[]) {
    if (!this.noting && !lineage.some(Boolean)) return
    addSources(lineage, await this.askNotes(backendNodeId, READ_SOURCES))
  }

  /** What `fn`, called on the element in the world of the notes, says; null when it doesn't. */
  async askNotes(backendNodeId: number, fn: string, args: unknown[] = []): Promise<unknown> {
    const read = async () => {
      const { frameTree } = await this.cmd<{ frameTree: { frame: { id: string } } }>(
        'Page.getFrameTree',
      )
      const world = await this.cmd<{ executionContextId: number }>('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id,
        worldName: NOTES_WORLD,
      })
      return this.callOn(backendNodeId, fn, args, world.executionContextId)
    }
    return Promise.race([read().catch(() => null), sleep(NOTES_TIMEOUT_MS, null)])
  }

  /** backendNodeId of the element's parent element (null for documentElement or detached). */
  parentOf(backendNodeId: number): Promise<number | null> {
    return this.nodeFrom(
      backendNodeId,
      'function () { const p = this.parentElement; return p && p !== document.documentElement ? p : null }',
    )
  }

  /**
   * The element's computed styles with `state` forced on it (`:hover`, `:focus`…), as
   * `inspect` reads them. Transitions are let finish first (up to STATE_SETTLE_MAX_MS), so
   * what's read is where the state ends up, not where it starts.
   */
  async stateStyles(backendNodeId: number, state: ForcedState): Promise<Record<string, string>> {
    await this.ready()
    return this.exclusive(async () => {
      const { nodeId } = await this.pushNode(backendNodeId)
      return this.withCss(async () => {
        const classes = state === 'focus' ? ['focus', 'focus-visible', 'focus-within'] : [state]
        await this.cmd('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: classes })
        try {
          const { computedStyle } = await this.cmd<{
            computedStyle: { name: string; value: string }[]
          }>('CSS.getComputedStyleForNode', { nodeId })
          const value = (name: string) => computedStyle.find((style) => style.name === name)?.value
          const settle = transitionTime(value('transition-duration'), value('transition-delay'))
          if (settle > 0) await new Promise((resolve) => setTimeout(resolve, settle))
          return await this.computedStyles(nodeId)
        } finally {
          await this.cmd('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }).catch(
            () => undefined,
          )
        }
      })
    })
  }

  /**
   * backendNodeId of the element at `point` (CSS pixels in the viewport); null over nothing.
   * It's what's drawn on top there, even with pointer-events: none (a disabled button, the
   * icon in a button), unless that paints nothing there (`paintsNothing`: a toast library's
   * empty full-viewport layer, a menu faded out). Then it's what's drawn on top under that
   * layer: what a click there reaches, or a disabled button or icon inside it
   * (`drawnInside`). Holds no node ids, so it runs unlocked.
   */
  async nodeAt(point: Point): Promise<number | null> {
    await this.ready()
    try {
      // The protocol hit-tests document coordinates, not the viewport's: past the first
      // screen, a viewport point would land on whatever was scrolled away.
      const { cssLayoutViewport: scroll } = await this.cmd<{
        cssLayoutViewport: { pageX: number; pageY: number }
      }>('Page.getLayoutMetrics')
      const onPage = pageFromViewport(
        viewportPointFrom(point),
        pagePoint(scroll.pageX, scroll.pageY),
      )
      const hit = (ignorePointerEventsNone: boolean) =>
        this.cmd<{ backendNodeId?: number }>('DOM.getNodeForLocation', {
          x: Math.round(onPage.x),
          y: Math.round(onPage.y),
          includeUserAgentShadowDOM: false,
          ignorePointerEventsNone,
        }).then(
          ({ backendNodeId }) => backendNodeId ?? null,
          () => null,
        )
      // Sent together, the two take one round trip. They differ only when what's on top has
      // pointer-events: none (or is inert), and only then is the page asked what it paints.
      const [shown, clicked] = await Promise.all([hit(true), hit(false)])
      if (shown === null) return null
      if (clicked === null || clicked === shown) return await this.originatingElement(shown)
      const [kept, empty] = await Promise.all([
        this.originatingElement(shown),
        this.paintsNothingAt(shown, point),
      ])
      // Generated content (`::after`) is still picked as its element, whatever it paints.
      if (kept !== shown || !empty) return kept
      const [reached, drawn] = await Promise.all([
        this.originatingElement(clicked),
        this.drawnInside(clicked, point),
      ])
      return drawn ?? reached
    } catch {
      return null
    }
  }

  /**
   * The element with pointer-events: none inside `backendNodeId`, what a click at `point`
   * reaches, that's drawn on top there (`topmostDrawn`): a disabled button, the icon in a
   * button. Null when there's none. The page finds the elements and says what each paints,
   * so the protocol checks that the box of the one picked holds the point: a page can at most
   * pick another element under the pointer.
   */
  private async drawnInside(backendNodeId: number, point: Point): Promise<number | null> {
    const { x, y } = point
    const found = await this.callOn(backendNodeId, DRAWN_INSIDE, [x, y, PAINT_STYLES]).catch(
      () => null,
    )
    const index = topmostDrawn(found)
    if (index < 0) return null
    const node = await this.nodeFrom(backendNodeId, UNDER_AT, [x, y, index])
    const box = node === null ? null : await this.box(node)
    if (!box) return null
    return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height
      ? node
      : null
  }

  /**
   * Whether the element paints nothing at `point`, CSS pixels in the viewport
   * (`paintsNothing`); false when the page won't say, which keeps the pick on it.
   */
  private async paintsNothingAt(backendNodeId: number, point: Point): Promise<boolean> {
    const facts = await this.callOn(backendNodeId, PAINT_FACTS, [
      point.x,
      point.y,
      PAINT_STYLES,
    ]).catch(() => null)
    return paintsNothing(facts)
  }

  /** The element's border box in the viewport; null when it has none (or is gone). */
  async box(backendNodeId: number): Promise<Rect | null> {
    const rect = await this.boxRect(backendNodeId).catch(() => null)
    return rect && (rect.width > 0 || rect.height > 0) ? rect : null
  }

  /** How far the page is scrolled: page coordinates less these are the viewport's. */
  async scroll(): Promise<Point> {
    const { cssVisualViewport } = await this.cmd<{
      cssVisualViewport: { pageX: number; pageY: number }
    }>('Page.getLayoutMetrics')
    const scroll = pagePoint(cssVisualViewport.pageX, cssVisualViewport.pageY)
    return { x: scroll.x, y: scroll.y }
  }

  /**
   * The words a person can see in the element (VISIBLE_WORDS); none when it can't say within
   * VISIBLE_WORDS_MS, as a busy page may not: the microphone waits for them.
   */
  async visibleWords(backendNodeId: number): Promise<string[]> {
    const words = this.callOn(backendNodeId, VISIBLE_WORDS).then(hintWords, () => [])
    const late = new Promise<string[]>((resolve) => setTimeout(resolve, VISIBLE_WORDS_MS, []))
    return Promise.race([words, late])
  }

  /**
   * What the picking label calls the element: what it is (its tag, or for a plain div or
   * span its role) and its nearest component, if any. Page data, checked like a component name.
   */
  async label(backendNodeId: number): Promise<HoverLabel> {
    const { node } = await this.cmd<{ node: { localName: string; attributes?: string[] } }>(
      'DOM.describeNode',
      { backendNodeId },
    )
    const attrs = node.attributes ?? []
    const roleAt = attrs.findIndex((name, i) => i % 2 === 0 && name === 'role')
    const role = roleAt >= 0 ? attrs[roleAt + 1] : ''
    // A <div role="button"> is a button to whoever looks at it; a real <button> says so itself.
    const generic = node.localName === 'div' || node.localName === 'span'
    const tag = generic && role && ROLE_NAME.test(role) ? role : node.localName
    const component = await this.callOn(backendNodeId, HOVER_NAME).catch(() => null)
    return {
      tag,
      component: typeof component === 'string' && COMPONENT_NAME.test(component) ? component : null,
    }
  }

  /**
   * A screenshot of `rect` (CSS pixels in the viewport, kept within it) for an area the user
   * dragged out, framed exactly, with where it was.
   */
  async captureArea(rect: Rect) {
    await this.ready()
    return this.exclusive(async () => {
      const viewport = await this.viewport()
      const shot = await this.capture(rect, viewport, 0, false)
      return { viewport, shot }
    })
  }

  /**
   * backendNodeId of the smallest element around all of `rect` (see CONTAINER), found from
   * the element at its center; null when only the page is.
   */
  async containerOf(rect: Rect): Promise<number | null> {
    const center = await this.nodeAt({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 })
    if (center === null) return null
    return this.nodeFrom(center, CONTAINER, [rect.x, rect.y, rect.width, rect.height])
  }

  /**
   * Raw CDP access for the agent's preview tools; shares this debugger session. Unlocked:
   * sequences that hold node ids or change emulation belong in `exclusive`.
   */
  async command<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    await this.ready()
    return this.cmd<T>(method, params)
  }

  /** `Page.captureScreenshot`, for callers holding the lock; see page-capture.ts. */
  async captureScreenshot(params: Record<string, unknown>): Promise<{ data: string }> {
    await this.ready()
    const sent = this.dbg.sendCommand('Page.captureScreenshot', params) as Promise<{
      data: string
    }>
    return awaitCapture(this.wc, sent, COMMAND_TIMEOUT_MS, () => this.emit('emulationLost'))
  }

  /** Runs `act` with the page drawing frames even while it's out of sight (page-capture.ts). */
  whileDrawing<T>(unseen: boolean, act: () => Promise<T>): Promise<T> {
    return whileDrawing(this.wc, unseen, act)
  }

  dispose() {
    this.removeAllListeners()
    this.wantsNotes = null
    this.dropHighlight()
    if (this.cssIdle) clearTimeout(this.cssIdle)
    this.cssIdle = null
    this.arrival.dispose()
    if (!this.wc.isDestroyed()) {
      this.wc.off('did-navigate', this.onNavigated)
      this.wc.off('did-start-navigation', this.onLeaving)
    }
    if (this.dbg.isAttached()) this.dbg.detach()
  }

  /** Unlocked; callers hold the lock across the node ids it uses. */
  private async findNode(selector: string): Promise<number> {
    await this.ready()
    const { root } = await this.cmd<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 })
    const { nodeId } = await this.cmd<{ nodeId: number }>('DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    }).catch((error: unknown) => {
      // Chromium's only error for a selector that doesn't parse; anything else is real.
      if (error instanceof Error && error.message.includes('DOM Error while querying')) {
        throw new Error(`Invalid selector: ${selector}`)
      }
      throw error
    })
    if (!nodeId)
      throw new Error(
        `No element matches ${selector}; call preview_snapshot to see current selectors`,
      )
    const { node } = await this.cmd<{ node: { backendNodeId: number } }>('DOM.describeNode', {
      nodeId,
    })
    return node.backendNodeId
  }

  /** No-op once `token` is superseded, so a cleared highlight can't reappear late. */
  private async showHighlight(backendNodeId: number, token = this.highlightToken) {
    await this.ready()
    if (token !== this.highlightToken) return
    await this.cmd('Overlay.highlightNode', {
      backendNodeId,
      highlightConfig: highlightConfig(),
    })
    if (token === this.highlightToken) this.highlighted = backendNodeId
  }

  private async hideOverlay() {
    try {
      if (this.dbg.isAttached()) await this.cmd('Overlay.hideHighlight')
    } catch {
      // The page is gone, and the highlight with it.
    }
  }

  /** An element of the page is outlined, in the page itself. */
  get outlines() {
    return this.highlighted !== null
  }

  private async withoutHighlight<T>(fn: () => Promise<T>): Promise<T> {
    if (this.highlighted === null) return fn()
    await this.hideOverlay()
    try {
      return await fn()
    } finally {
      // Restore what's current now; the selection may have gone away meanwhile.
      const node = this.highlighted
      if (node !== null) {
        await this.showHighlight(node).catch(() => {
          // The node is gone, e.g. replaced by hot reload.
          if (this.highlighted === node) this.highlighted = null
        })
      }
    }
  }

  private async boxRect(backendNodeId: number): Promise<Rect> {
    try {
      const { model } = await this.cmd<{ model: { border: number[] } }>('DOM.getBoxModel', {
        backendNodeId,
      })
      const xs = [model.border[0], model.border[2], model.border[4], model.border[6]]
      const ys = [model.border[1], model.border[3], model.border[5], model.border[7]]
      const x = Math.min(...xs)
      const y = Math.min(...ys)
      return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }
    } catch {
      // Elements without layout (display: contents, hidden) have no box model.
      return { x: 0, y: 0, width: 0, height: 0 }
    }
  }

  private async viewport() {
    const { cssLayoutViewport } = await this.cmd<{
      cssLayoutViewport: { clientWidth: number; clientHeight: number }
    }>('Page.getLayoutMetrics')
    return { width: cssLayoutViewport.clientWidth, height: cssLayoutViewport.clientHeight }
  }

  /**
   * Unlocked; `inspect` holds the lock around it. Binds `backendNodeId` to a node id. The
   * push reports every node on the path down to it (`DOM.setChildNodes`, sent before the
   * reply), so the element's and its ancestors' source attributes come at no extra cost,
   * from the protocol rather than page JavaScript that could misreport them.
   */
  private async pushNode(backendNodeId: number) {
    const nodes = new Map<number, LineageNode>()
    const collect = (_event: unknown, method: string, params: unknown) => {
      if (method === 'DOM.setChildNodes') addPathNodes(nodes, params)
    }
    this.dbg.on('message', collect)
    try {
      await this.cmd('DOM.getDocument', { depth: 0 })
      const { nodeIds } = await this.cmd<{ nodeIds: number[] }>(
        'DOM.pushNodesByBackendIdsToFrontend',
        { backendNodeIds: [backendNodeId] },
      )
      const nodeId = nodeIds[0]
      const lineage: (SourceTag | null)[] = []
      for (let node = nodes.get(nodeId); node && lineage.length < MAX_LINEAGE; ) {
        lineage.push(node.tag)
        node = node.parentId === undefined ? undefined : nodes.get(node.parentId)
      }
      return { nodeId, lineage }
    } finally {
      this.dbg.off('message', collect)
    }
  }

  /** Uses of the CSS domain under way, and the wait before it's turned off after the last. */
  private cssUses = 0
  private cssIdle: NodeJS.Timeout | null = null

  /**
   * Runs `fn` with the CSS domain on, and off again once nothing has read styles for a while
   * (reads come in runs) or a new page starts: left on, Chromium reads every stylesheet again
   * on each later load, seconds for a big one built with `insertRule`.
   */
  private async withCss<T>(fn: () => Promise<T>): Promise<T> {
    this.cssUses++
    if (this.cssIdle) clearTimeout(this.cssIdle)
    this.cssIdle = null
    try {
      await this.cmd('CSS.enable')
      return await fn()
    } finally {
      if (--this.cssUses === 0) this.cssIdle = setTimeout(this.cssOff, CSS_IDLE_MS)
    }
  }

  private readonly cssOff = () => {
    if (!this.cssIdle) return
    clearTimeout(this.cssIdle)
    this.cssIdle = null
    if (this.dbg.isAttached()) void this.cmd('CSS.disable').catch(() => undefined)
  }

  private readonly onLeaving = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (event.isMainFrame && !event.isSameDocument) this.cssOff()
  }

  /** Unlocked; `inspect` holds the lock around it. */
  private async computedStyles(nodeId: number) {
    const { computedStyle } = await this.withCss(() =>
      this.cmd<{ computedStyle: { name: string; value: string }[] }>(
        'CSS.getComputedStyleForNode',
        { nodeId },
      ),
    )
    const computed = new Map(computedStyle.map(({ name, value }) => [name, value]))
    for (const [shorthand, longhands] of Object.entries(BOX_SHORTHANDS)) {
      const values = longhands.map((name) => computed.get(name) ?? '')
      if (values.some((value) => !value)) continue
      computed.set(shorthand, collapseBox(values))
    }
    foldShorthands(computed)
    const borderless = computed.get('border-style') === 'none'
    const styles: Record<string, string> = {}
    for (const name of STYLE_KEYS) {
      const value = computed.get(name) ?? ''
      if (DEFAULT_STYLE_VALUES.has(value) || PROPERTY_DEFAULTS[name]?.includes(value)) continue
      if (name === 'outline' && /\snone\s/.test(` ${value} `)) continue
      if (borderless && name.startsWith('border-') && name !== 'border-radius') continue
      styles[name] = value.length > 200 ? `${value.slice(0, 200)}…` : value
    }
    return styles
  }

  /** Untrusted page data: bounded in time and validated field by field. */
  private async reactInfo(
    backendNodeId: number,
    wait: boolean,
    said?: string,
  ): Promise<ReactInfo | null> {
    let objectId: string | undefined
    try {
      const { object } = await this.cmd<{ object: { objectId: string } }>('DOM.resolveNode', {
        backendNodeId,
      })
      objectId = object.objectId
      // By reference: of the component's function, only V8 knows where its code is.
      const objectGroup = `gui-react-${randomUUID()}`
      const call = this.cmd<{ result: { objectId?: string }; exceptionDetails?: unknown }>(
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: REACT_INFO,
          arguments: [{ value: wait }, { value: said }],
          objectGroup,
          awaitPromise: true,
        },
      )
      const read = async () => {
        const { result, exceptionDetails } = await call
        if (!result.objectId || exceptionDetails) return null
        const [info, at] = await Promise.all([
          this.cmd<{ result: { value: unknown } }>('Runtime.callFunctionOn', {
            objectId: result.objectId,
            functionDeclaration: 'function () { const { drawnBy, ...info } = this; return info }',
            returnByValue: true,
          }),
          this.codePlaces(result.objectId).catch(() => []),
        ])
        return parseReactInfo(info.result.value, at)
      }
      const answer = read().finally(() => {
        void this.cmd('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined)
      })
      const timeout = new Promise<null>((resolve) => setTimeout(resolve, REACT_TIMEOUT_MS, null))
      return await Promise.race([answer, timeout])
    } catch {
      return null
    } finally {
      if (objectId) void this.cmd('Runtime.releaseObject', { objectId }).catch(() => undefined)
    }
  }

  /** Where the code of each function in an object's `drawnBy` is, in its script: both from 1. */
  private async codePlaces(objectId: string) {
    const read = (objectId = '') =>
      this.cmd<{
        result: { name: string; value?: { objectId?: string } }[]
        internalProperties?: {
          name: string
          value?: { value?: { lineNumber: number; columnNumber: number } }
        }[]
      }>('Runtime.getProperties', { objectId, ownProperties: true })
    const info = await read(objectId)
    const list = await read(info.result.find(({ name }) => name === 'drawnBy')?.value?.objectId)
    return Promise.all(
      [0, 1, 2, 3].map(async (i) => {
        const its = list.result.find(({ name }) => name === `${i}`)?.value?.objectId
        const { internalProperties = [] } = its ? await read(its) : {}
        const found = internalProperties.find(({ name }) => name === '[[FunctionLocation]]')
        const at = found?.value?.value
        return at ? { line: at.lineNumber + 1, column: at.columnNumber + 1 } : null
      }),
    )
  }

  /** Where Svelte or Preact say the element was written; null when neither drew it. */
  private async writtenSource(backendNodeId: number) {
    const asked = this.callOn(backendNodeId, WRITTEN).catch(() => null)
    return parseWritten(await Promise.race([asked, sleep(WRITTEN_TIMEOUT_MS, null)]))
  }

  /** The element and `pad` around it, within the viewport; where, in page coordinates. */
  private async capture(
    rect: Rect,
    viewport: { width: number; height: number },
    pad = CROP_MARGIN,
    minContext = true,
  ) {
    const { x, y, width, height } = elementCropRect(rect, viewport, pad, minContext)
    if (width < 2 || height < 2) return null
    const { cssVisualViewport: scroll } = await this.cmd<{
      cssVisualViewport: { pageX: number; pageY: number }
    }>('Page.getLayoutMetrics')
    // Hide our overlay so it isn't baked into the crop.
    await this.clearHighlight()
    // The view shows the page at its frame's scale. At least a pixel: an empty rect would
    // capture the whole view.
    const scale = this.viewScale()
    const view = viewRectFromViewport(viewportRect(x, y, width, height), scale)
    const image = await this.wc.capturePage({
      x: Math.round(view.x),
      y: Math.round(view.y),
      width: Math.max(1, Math.round(view.width)),
      height: Math.max(1, Math.round(view.height)),
    })
    if (image.isEmpty()) return null
    const size = image.getSize()
    const scaled = size.width > 1200 ? image.resize({ width: 1200, quality: 'good' }) : image
    const origin = pagePoint(scroll.pageX, scroll.pageY)
    const onPage = (box: Rect) => {
      const page = pageRectFromViewport(viewportRect(box.x, box.y, box.width, box.height), origin)
      return { x: page.x, y: page.y, width: page.width, height: page.height }
    }
    return {
      dataUrl: scaled.toDataURL(),
      crop: { area: onPage({ x, y, width, height }), element: onPage(rect) },
    }
  }

  /**
   * Calls page JavaScript on the element with `args`, by value; bounded like REACT_INFO,
   * untrusted.
   */
  private async callOn(
    backendNodeId: number,
    functionDeclaration: string,
    args: unknown[] = [],
    executionContextId?: number,
  ): Promise<unknown> {
    const { object } = await this.cmd<{ object: { objectId: string } }>('DOM.resolveNode', {
      backendNodeId,
      ...(executionContextId === undefined ? {} : { executionContextId }),
    })
    try {
      const { result, exceptionDetails } = await this.cmd<{
        result: { value?: unknown }
        exceptionDetails?: unknown
      }>('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
      })
      return exceptionDetails ? null : result.value
    } finally {
      void this.cmd('Runtime.releaseObject', { objectId: object.objectId }).catch(() => undefined)
    }
  }

  /**
   * backendNodeId of the node page JavaScript returns when called on the node with `args`;
   * null when it returns none. Untrusted: it only chooses which node main then describes over
   * the protocol.
   */
  private async nodeFrom(
    backendNodeId: number,
    functionDeclaration: string,
    args: unknown[] = [],
  ): Promise<number | null> {
    let objectId: string | undefined
    let found: string | undefined
    try {
      const { object } = await this.cmd<{ object: { objectId: string } }>('DOM.resolveNode', {
        backendNodeId,
      })
      objectId = object.objectId
      const { result } = await this.cmd<{ result: { objectId?: string; subtype?: string } }>(
        'Runtime.callFunctionOn',
        { objectId, functionDeclaration, arguments: args.map((value) => ({ value })) },
      )
      found = result.subtype === 'node' ? result.objectId : undefined
      if (!found) return null
      const { node } = await this.cmd<{ node: { backendNodeId: number } }>('DOM.describeNode', {
        objectId: found,
      })
      return node.backendNodeId
    } catch {
      return null
    } finally {
      for (const id of [objectId, found]) {
        if (id) void this.cmd('Runtime.releaseObject', { objectId: id }).catch(() => undefined)
      }
    }
  }

  /**
   * The hit test reports generated content (`::before`, `::after`, `::marker`,
   * `::first-letter`) as a node of its own, with no HTML, component or source to pick. A click
   * there reaches the element it belongs to, so that's the element; the node itself if the page
   * won't say which.
   */
  private async originatingElement(backendNodeId: number): Promise<number> {
    const { node } = await this.cmd<{ node: { pseudoType?: string } }>('DOM.describeNode', {
      backendNodeId,
    })
    if (!node.pseudoType) return backendNodeId
    return (await this.nodeFrom(backendNodeId, ORIGINATING_ELEMENT)) ?? backendNodeId
  }

  private async ready() {
    if (!this.dbg.isAttached()) this.dbg.attach('1.3')
    // Idempotent; re-run because renderer swaps on cross-origin navigation can drop domain state.
    await this.cmd('DOM.enable')
    await this.cmd('Overlay.enable')
  }

  /** Bounded: a page stuck in a script would otherwise hold `exclusive` forever. */
  private cmd<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (method === 'DOM.getDocument') this.nodesHeld = true
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${method} timed out`)), COMMAND_TIMEOUT_MS)
    })
    return Promise.race([this.dbg.sendCommand(method, params) as Promise<T>, timeout]).finally(() =>
      clearTimeout(timer),
    )
  }
}

/** Writes four box values the way a person would: `8px`, `8px 16px`, `8px 16px 4px`. */
function collapseBox([top, right, bottom, left]: string[]) {
  if (right === left) {
    if (top === bottom) return top === right ? top : `${top} ${right}`
    return `${top} ${right} ${bottom}`
  }
  return `${top} ${right} ${bottom} ${left}`
}

const COMPONENT_NAME = /^[A-Za-z_$][\w$.]{0,79}$/
/** An ARIA role, as a label shows it */
const ROLE_NAME = /^[a-z]{1,24}$/

/** What Design mode's label calls the element under the pointer (`Inspector.label`) */
export interface HoverLabel {
  /** What it is: `h1`, `button`, `section` */
  tag: string
  /** The component that renders it, when the page says */
  component: string | null
}

function oneLine(value: unknown, max: number) {
  return typeof value === 'string' ? value.replace(/[\s\p{Cc}]+/gu, ' ').slice(0, max) : ''
}

/** `at`: where V8 says the component's code is, which the page has no say in */
function parseReactInfo(value: unknown, at: CodePlace[]): ReactInfo | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const componentStack = Array.isArray(raw.componentStack)
    ? raw.componentStack
        .filter((name): name is string => typeof name === 'string' && COMPONENT_NAME.test(name))
        .slice(0, 6)
    : []
  let debugSource: ReactInfo['debugSource'] = null
  const source = raw.debugSource as Record<string, unknown> | null
  if (
    source &&
    typeof source.fileName === 'string' &&
    source.fileName.length < 1000 &&
    Number.isInteger(source.lineNumber) &&
    (source.lineNumber as number) > 0
  ) {
    debugSource = {
      fileName: source.fileName,
      lineNumber: source.lineNumber as number,
      columnNumber: Number.isInteger(source.columnNumber)
        ? (source.columnNumber as number)
        : undefined,
    }
  }
  return {
    selector: oneLine(raw.selector, 300),
    componentStack,
    debugStack: typeof raw.debugStack === 'string' ? raw.debugStack.slice(0, 20_000) : null,
    debugSource,
    servedStack: typeof raw.servedStack === 'string' ? raw.servedStack.slice(0, 20_000) : null,
    drawn: parseDrawn(raw.drawn),
    vueFile:
      typeof raw.vueFile === 'string' && /^.{1,1000}\.vue$/.test(raw.vueFile) ? raw.vueFile : null,
    facts: parseFacts(raw.facts, at),
  }
}

type CodePlace = { line: number; column: number } | null

function parseFacts(value: unknown, at: CodePlace[]): PlaceFacts | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as { [name in keyof PlaceFacts | 'around']?: unknown }
  const list = (value: unknown) => (Array.isArray(value) ? value.slice(0, 50) : [])
  const look = raw.look as PlaceFacts['look']
  const strings = (values: unknown[]) =>
    values.every((value) => value === null || typeof value === 'string')
  const isPlace = (at: PlaceFacts['near'][number] | null) =>
    Number.isInteger(at?.line) && strings([at?.tag])
  return {
    since: typeof raw.since === 'number' ? raw.since : 0,
    scripts: list(raw.scripts).filter(
      (script) => typeof script?.url === 'string' && typeof script.at === 'number',
    ),
    code: typeof raw.code === 'string' ? raw.code.slice(0, 200_000) : null,
    within: [raw.code, ...list(raw.around)].flatMap((code, i) => {
      const its = at[i]
      return its && typeof code === 'string' && code.length <= 200_000 ? [{ code, ...its }] : []
    }),
    last: raw.last === true,
    look:
      typeof look?.tag === 'string' &&
      look.props &&
      JSON.stringify(look).length < 30_000 &&
      strings([look.text, ...Object.values(look.props)])
        ? look
        : null,
    places: list(raw.places).filter(isPlace),
    near: list(raw.near).filter(isPlace),
  }
}

function parseDrawn(value: unknown): ReactInfo['drawn'] {
  if (!value || typeof value !== 'object') return null
  const { id, className, text } = value as Record<string, unknown>
  const known = [id, className, text].every(
    (part) => part === null || (typeof part === 'string' && part.length <= 10_000),
  )
  return known ? ({ id, className, text } as ReactInfo['drawn']) : null
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  nbsp: ' ',
}

/** Minimum CSS-pixel context box for element pick crops so tiny badges still show surroundings. */
const MIN_ELEMENT_CROP_WIDTH = 240
const MIN_ELEMENT_CROP_HEIGHT = 160

/**
 * Computes the viewport-clamped crop rect around `rect`. When `minContext` is true (element picks),
 * small elements expand evenly around their center to at least 240×160 CSS px (clamped to the
 * viewport) so badges and icons carry surrounding layout context.
 */
export function elementCropRect(
  rect: Rect,
  viewport: { width: number; height: number },
  pad = CROP_MARGIN,
  minContext = true,
): Rect {
  let x1 = rect.x - pad
  let y1 = rect.y - pad
  let x2 = rect.x + rect.width + pad
  let y2 = rect.y + rect.height + pad

  if (minContext) {
    const targetW = Math.min(viewport.width, Math.max(x2 - x1, MIN_ELEMENT_CROP_WIDTH))
    const targetH = Math.min(viewport.height, Math.max(y2 - y1, MIN_ELEMENT_CROP_HEIGHT))
    const cx = rect.x + rect.width / 2
    const cy = rect.y + rect.height / 2
    if (x2 - x1 < targetW) {
      x1 = cx - targetW / 2
      x2 = cx + targetW / 2
      if (x1 < 0) {
        x2 -= x1
        x1 = 0
      } else if (x2 > viewport.width) {
        x1 -= x2 - viewport.width
        x2 = viewport.width
      }
    }
    if (y2 - y1 < targetH) {
      y1 = cy - targetH / 2
      y2 = cy + targetH / 2
      if (y1 < 0) {
        y2 -= y1
        y1 = 0
      } else if (y2 > viewport.height) {
        y1 -= y2 - viewport.height
        y2 = viewport.height
      }
    }
  }

  const x = Math.max(0, Math.floor(x1))
  const y = Math.max(0, Math.floor(y1))
  const width = Math.min(viewport.width, Math.ceil(x2)) - x
  const height = Math.min(viewport.height, Math.ceil(y2)) - y
  return { x, y, width, height }
}

/** Strips noisy framework location attributes (e.g. Phoenix `data-phx-loc`) from element HTML. */
export function cleanPickedHtml(html: string): string {
  return html.replace(/<!--[\s\S]*?-->|<[^>]+>/g, (match) =>
    match.startsWith('<!--')
      ? match
      : match.replace(/\s+data-phx-loc=(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi, ''),
  )
}

export function textFromHtml(html: string) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_match, name: string) => ENTITIES[name] ?? ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// React's replayed server-component frames wrap the real URL: rsc://React/Server/<url>?<n>
const SERVER_FRAME = /(?:rsc|about):\/\/React\/[^/\s]+\/(.+?)\?\d+(?=:\d+:\d+)/g

const unwrapServed = (stack: string) =>
  stack.replace(SERVER_FRAME, (_match, inner: string) => {
    try {
      return decodeURI(inner)
    } catch {
      return inner
    }
  })

/** Where the element was written, by React's debug data; exported for tests. */
export async function locateSource(
  react: ReactInfo | null,
  projectRoot: string | null,
  devOrigin: string | null,
  options: {
    remote?: boolean
    allowedOrigin?: string
    read?: ReadFromApp
    repoRoot?: string
    /** The element's tag: its source may be asked of the app's server */
    servedTag?: string
  } = {},
): Promise<SourceLocation | null> {
  if (!react) return null
  const { debugSource, debugStack, vueFile, servedStack, drawn, facts, componentStack } = react
  const remote = options.remote === true
  const { servedTag: tag, repoRoot, read } = options
  const check = (found: SourceLocation, frame: StackFrame | null) => {
    if (remote || !projectRoot) return found
    // The page's own objects can throw: then nothing says which drawing the place is of.
    if (!facts) return { ...found, approximate: true }
    const app = { projectRoot, origin: devOrigin, owner: componentStack[0], read }
    return placeNow(found, frame, app, facts)
  }
  const inFile = debugSource?.fileName ?? vueFile
  if (inFile) {
    const file = normalizeSourcePath(inFile, projectRoot, remote)
    if (file && (remote || (projectRoot && (await isFile(join(projectRoot, file)))))) {
      const { lineNumber: line = 1, columnNumber: column } = debugSource ?? {}
      return check({ file, line, column, approximate: !debugSource }, null)
    }
  }
  if (!debugStack) return null
  if (servedStack && drawn && tag && projectRoot && devOrigin && !remote) {
    const from = { projectRoot, repoRoot, origin: devOrigin, drawn: { ...drawn, tag }, read }
    const served = await resolveServed(unwrapServed(servedStack), from)
    if (served) return served
  }
  return resolveStack(unwrapServed(debugStack), projectRoot, devOrigin ?? undefined, {
    remote,
    allowedOrigin: options.allowedOrigin,
    since: facts?.since,
    check,
    read,
  })
}

/** Records the nodes of a `DOM.setChildNodes` event: each one's parent and source tag. */
function addPathNodes(into: Map<number, LineageNode>, params: unknown) {
  const event = params as {
    parentId?: number
    nodes?: { nodeId: number; parentId?: number; attributes?: string[] }[]
  }
  for (const node of event.nodes ?? []) {
    into.set(node.nodeId, {
      parentId: node.parentId ?? event.parentId,
      tag: sourceTag(node.attributes ?? []),
    })
  }
}

/** The first SOURCE_ATTRIBUTES pair an element carries; attributes come as name, value, … */
function sourceTag(attributes: string[]): SourceTag | null {
  const value = (name: string) => {
    for (let i = 0; i + 1 < attributes.length; i += 2) {
      if (attributes[i] === name) return attributes[i + 1]
    }
    return null
  }
  for (const names of SOURCE_ATTRIBUTES) {
    const file = value(names.file)
    if (file && file.length < 1000) return { file, loc: value(names.loc) }
  }
  return null
}

/**
 * Where the nearest element with source attributes (the picked one or an ancestor) was
 * written. A library's component (Astro's <Image>) is passed over for the app element
 * around it, so that location is approximate.
 */
async function sourceFromAttributes(
  lineage: (SourceTag | null)[],
  projectRoot: string | null,
  remote = false,
): Promise<SourceLocation | null> {
  let passedLibrary = false
  for (const tag of lineage.slice(0, SOURCE_ANCESTORS + 1)) {
    if (!tag) continue
    if (tag.file.replace(/\\/g, '/').split('/').includes('node_modules')) {
      passedLibrary = true
      continue
    }
    if (tag.seen && projectRoot) {
      const inside = projectRelativePath(tag.file, projectRoot)
      const located = inside && (await locateNoted(tag, inside, projectRoot))
      if (located) return { ...located, approximate: located.approximate || passedLibrary }
      // A component's file: the closest element around it may still have one.
      if (!tag.loc) continue
      if (tag.seen.taken) return null
    }
    // Outside this root: a monorepo app's caller tries again from the repo root.
    const file = projectRelativePath(tag.file, projectRoot, remote)
    if (!file || (!remote && (!projectRoot || !(await isFile(join(projectRoot, file))))))
      return null
    const loc = /^(\d{1,7})(?::(\d{1,7}))?$/.exec(tag.loc ?? '')
    const line = Number(loc?.[1])
    if (!loc || line < 1) return { file, line: 1, approximate: true }
    const column = loc[2] ? Number(loc[2]) : undefined
    // On this computer it's checked against the file, unless the page didn't answer just now.
    return { file, line, column, approximate: passedLibrary || !remote }
  }
  return null
}

const FILE_NAME = /^[A-Za-z_$][\w$.-]{0,79}$/

/** Names of the files that wrote the element and its ancestors, innermost first: `Hero`, `Layout`. */
function fileStack(lineage: (SourceTag | null)[]): string[] {
  const names: string[] = []
  for (const tag of lineage) {
    if (!tag) continue
    const base = tag.file.slice(Math.max(tag.file.lastIndexOf('/'), tag.file.lastIndexOf('\\')) + 1)
    const dot = base.lastIndexOf('.')
    const name = dot > 0 ? base.slice(0, dot) : base
    if (FILE_NAME.test(name) && !names.includes(name)) names.push(name)
    if (names.length === MAX_FILE_STACK) break
  }
  return names
}

async function isFile(path: string) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
