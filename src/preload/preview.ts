/// <reference lib="dom" />

import { ipcRenderer, webFrame } from 'electron'
import { IS_MAC } from '../shared/platform'
import { isRulersKey, PreviewGuides } from '../shared/preview-guides'
import { MAX_PREVIEW_TEXT, PreviewText } from '../shared/preview-text'
import { type PreviewPan, PreviewView, type PreviewWheel } from '../shared/preview-view'
import { ACCENT } from '../shared/theme'

// Double-click page copy in Design mode to edit it in place: main asks for the text where it
// was double-clicked (`PreviewText.begin`), then writes the edit to the source
// (src/main/text-edit.ts) or hands it to the agent. A double-click in the app itself is the
// app's: it selects a word, as in a browser. This runs in the preview's isolated world: the
// page can't reach it or fake main's messages, and it only reads and edits the DOM.

/** Elements whose text isn't copy to rewrite: form controls, code, drawings. */
const NOT_COPY = 'input,textarea,select,option,script,style,svg,canvas,video,audio,iframe'
/** What can't be typed around, inside an element with text of its own beside other things. */
const NOT_BESIDE = `${NOT_COPY.replace('svg,', '')},object,embed,[contenteditable]`

/** An element to edit, and what it says. */
interface Copy {
  el: HTMLElement
  before: string
  /** Its text that was clicked, where it holds more than text (an icon, a link) */
  part: Text[] | null
}

/** An element being edited, and how to put it back as it was. */
interface Editing extends Copy {
  id: string
  /** Children as the page made them, its own and theirs; React holds these, so they go back. */
  children: [Element, ChildNode[]][]
  /** What the text nodes said; typing changes the nodes themselves, so that goes back too. */
  texts: [Text, string][]
  editable: string | null
  outline: string
  outlineOffset: string
  /** What Return and Esc do, beside the element; Gui's own, in a closed shadow root */
  hint: HTMLElement
}

let editing: Editing | null = null
let starting = false

/** The element to edit where Design mode was double-clicked: one with text of its own there. */
function copyAt({ x, y }: { x: number; y: number }): Copy | null {
  const el = document.elementFromPoint(x, y)
  if (!(el instanceof HTMLElement) || el.isContentEditable || el.closest(NOT_COPY)) return null
  const before = saidIn(el)
  if (!before.trim() || before.length > MAX_PREVIEW_TEXT) return null
  const nodes = [...el.childNodes].filter((node) => node.nodeType !== Node.COMMENT_NODE)
  if (nodes.every(isText)) return { el, before, part: null }
  // Beside an icon, a link or bold words: the text under the pointer.
  const range = document.createRange()
  const hit = nodes.findIndex((node) => {
    range.selectNodeContents(node)
    const under = ({ left, right, top, bottom }: DOMRect) =>
      x >= left && x <= right && y >= top && y <= bottom
    return isText(node) && node.data.trim() && [...range.getClientRects()].some(under)
  })
  if (hit === -1 || el.querySelector(NOT_BESIDE)) return null
  let [from, to] = [hit, hit]
  while (isText(nodes[from - 1])) from--
  while (isText(nodes[to + 1])) to++
  return { el, before, part: nodes.slice(from, to + 1).filter(isText) }
}

const isText = (node: Node | undefined): node is Text => node?.nodeType === Node.TEXT_NODE

/** What an element says, up to `end` or from after `start`: not a drawing's own title. */
function saidIn(el: Element, { start, end }: { start?: Node; end?: Node } = {}) {
  const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  let said = ''
  for (let node = nodes.nextNode(); node && node !== end; node = nodes.nextNode()) {
    if (node === start) said = ''
    else if (node.nodeName === 'BR') said += ' '
    else if (isText(node) && !node.parentElement?.closest('svg')) said += node.data
  }
  return said
}

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim()

ipcRenderer.on(PreviewText.begin, (_event, at: unknown) => {
  if (editing || starting || !isPoint(at)) return
  const copy = copyAt(at)
  // Main hears of it too when there's nothing to edit: picking goes on then.
  const before = copy?.before ?? ''
  starting = true
  ipcRenderer
    .invoke(PreviewText.start, { x: at.x, y: at.y }, before, !!copy?.part)
    .then((id: unknown) => {
      if (!copy || typeof id !== 'string') return
      if (!copy.el.isConnected || saidIn(copy.el) !== before) {
        ipcRenderer.send(PreviewText.end, id, null)
        return
      }
      begin(copy, id)
    })
    .catch(() => undefined)
    .finally(() => {
      starting = false
    })
})

function isPoint(value: unknown): value is { x: number; y: number } {
  if (!value || typeof value !== 'object') return false
  const { x, y } = value as Record<string, unknown>
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x + y)
}

/** Below the element (above it near the viewport's bottom), at its left edge */
const HINT_GAP = 8
const HINT_HEIGHT = 24

/**
 * The hint beside an edit: Return keeps it, Esc cancels. Gui's own, so it sits in a closed
 * shadow root on the document element, out of the page's styles and its framework's way;
 * it never takes the pointer.
 */
function makeHint(): HTMLElement {
  const host = document.createElement('gui-text-edit-hint')
  const root = host.attachShadow({ mode: 'closed' })
  const style = document.createElement('style')
  style.textContent = `
    :host { all: initial; position: fixed; z-index: 2147483647; pointer-events: none;
      animation: in 120ms cubic-bezier(0.23, 1, 0.32, 1) both; }
    div { display: flex; align-items: center; gap: 4px; height: ${HINT_HEIGHT}px;
      padding: 0 8px; border-radius: 6px; background: rgba(20, 20, 22, 0.92); color: #e6e6e8;
      font: 500 11px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
      white-space: nowrap; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18); }
    kbd { font: inherit; color: #fff; }
    span { color: #9a9aa0; }
    span:not(:last-child) { margin-right: 6px; }
    @keyframes in { from { opacity: 0; transform: translateY(-2px); } }
    @media (prefers-reduced-motion: reduce) { :host { animation-name: fade; } }
    @keyframes fade { from { opacity: 0; } }
  `
  const line = document.createElement('div')
  for (const [key, what] of [
    [IS_MAC ? 'Return' : 'Enter', 'to keep'],
    ['Esc', 'to cancel'],
  ]) {
    const kbd = document.createElement('kbd')
    kbd.textContent = key
    const span = document.createElement('span')
    span.textContent = what
    line.append(kbd, span)
  }
  root.append(style, line)
  return host
}

/** Puts the hint under the element being edited, or over it when there's no room below. */
function placeHint() {
  const current = editing
  if (!current) return
  const rect = current.el.getBoundingClientRect()
  const below = rect.bottom + HINT_GAP
  const top =
    below + HINT_HEIGHT <= window.innerHeight
      ? below
      : Math.max(HINT_GAP, rect.top - HINT_GAP - HINT_HEIGHT)
  current.hint.style.top = `${Math.round(top)}px`
  current.hint.style.left = `${Math.round(Math.max(HINT_GAP, rect.left))}px`
}

function begin({ el, before, part }: Copy, id: string) {
  const parents = [el, ...el.querySelectorAll('*')]
  const children = parents.map((one): [Element, ChildNode[]] => [one, [...one.childNodes]])
  editing = {
    el,
    id,
    before,
    children,
    texts: children
      .flatMap(([, nodes]) => nodes)
      .filter(isText)
      .map((node) => [node, node.data]),
    part,
    editable: el.getAttribute('contenteditable'),
    outline: el.style.outline,
    outlineOffset: el.style.outlineOffset,
    hint: makeHint(),
  }
  document.documentElement.append(editing.hint)
  placeHint()
  el.contentEditable = 'plaintext-only'
  el.style.outline = `2px solid ${ACCENT.light}`
  el.style.outlineOffset = '2px'
  el.focus({ preventScroll: true })
  const range = document.createRange()
  range.selectNodeContents(el)
  const [first, last] = [part?.at(0), part?.at(-1)]
  if (first && last) {
    range.setStart(first, first.data.length - first.data.trimStart().length)
    range.setEnd(last, last.data.trimEnd().length)
  }
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  for (const type of KEYS) window.addEventListener(type, onKey, true)
  for (const type of POINTER) window.addEventListener(type, onPointer, true)
  el.addEventListener('focusout', onBlur)
  window.addEventListener('pagehide', onLeave)
  window.addEventListener('scroll', placeHint, { capture: true, passive: true })
  window.addEventListener('resize', placeHint)
}

/** Ends the edit: the element goes back to how the page made it, with the new text if any. */
function finish(keep: boolean) {
  const current = editing
  if (!current) return
  editing = null
  const { el } = current
  for (const type of KEYS) window.removeEventListener(type, onKey, true)
  for (const type of POINTER) window.removeEventListener(type, onPointer, true)
  el.removeEventListener('focusout', onBlur)
  window.removeEventListener('pagehide', onLeave)
  window.removeEventListener('scroll', placeHint, { capture: true })
  window.removeEventListener('resize', placeHint)
  current.hint.remove()

  const after = collapse(saidIn(el))
  const changed = keep && after !== collapse(current.before)
  if (current.editable === null) el.removeAttribute('contenteditable')
  else el.setAttribute('contenteditable', current.editable)
  el.style.outline = current.outline
  el.style.outlineOffset = current.outlineOffset
  for (const [parent, nodes] of current.children) {
    const same = nodes.length === parent.childNodes.length
    if (!same || nodes.some((node, i) => node !== parent.childNodes[i]))
      parent.replaceChildren(...nodes)
  }
  for (const [node, data] of current.texts) if (node.data !== data) node.data = data
  // Shown at once; the source change (or the agent's) follows with the next reload.
  const texts = current.part ?? current.texts.map(([node]) => node)
  if (changed && texts.length === 1) {
    // Beside other things only its own words are new, when all around them still says the same.
    const [text] = texts
    const head = collapse(saidIn(el, { end: text }))
    const tail = collapse(saidIn(el, { start: text }))
    const own = after.slice(head.length, after.length - tail.length)
    if (after === head + own + tail)
      text.data = text.data.replace(text.data.trim(), () => own.trim())
  }
  window.getSelection()?.removeAllRanges()
  ipcRenderer.send(PreviewText.end, current.id, changed ? after.slice(0, MAX_PREVIEW_TEXT) : null)
}

const KEYS = ['keydown', 'keypress', 'keyup'] as const
const POINTER = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick'] as const

/** Keys typed into the edit are the edit's alone: the page's shortcuts don't see them. */
function onKey(event: KeyboardEvent) {
  if (!editing?.el.contains(event.target as Node)) return
  event.stopPropagation()
  if (event.type !== 'keydown' || event.isComposing) return
  if (event.key === 'Enter') {
    event.preventDefault()
    finish(true)
  } else if (event.key === 'Escape') {
    event.preventDefault()
    finish(false)
  } else if (event.key === ' ' && editing.el.matches('button,summary')) {
    // There the space bar presses the button, and types nothing.
    event.preventDefault()
    document.execCommand('insertText', false, ' ')
  }
}

/** Clicks inside the edit place the caret; the page (a link around it, say) doesn't get them. */
function onPointer(event: Event) {
  if (!editing?.el.contains(event.target as Node)) return
  event.stopPropagation()
  if (event.type === 'click') event.preventDefault()
}

function onBlur() {
  finish(true)
}

function onLeave() {
  finish(false)
}

// The preview's camera (main/viewport.ts): Ctrl/⌘ + wheel, or a trackpad pinch (which arrives
// as ⌃-wheel), zooms around the pointer, and the middle button drags the page around. The page
// gets first shot at both (so a map, 3D view or canvas inside the app keeps its own zoom and
// middle-drag): Gui only takes the gesture if the event bubbles to the window unprevented.
// Same gestures as the design board.

/** A wheel's delta in pixels, whatever unit the device reports it in. */
function wheelPixels(event: WheelEvent) {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1
  return event.deltaY * unit
}

/**
 * Runs `handle` in the window's bubble phase, strictly after every listener the page itself
 * attached — including bubble listeners on `window`, which register after this preload runs.
 *
 * A non-passive capture listener keeps Chromium's event cancelable, then appends a one-shot
 * bubble listener on `window` behind the page's own `window` bubble listeners for that
 * dispatch. If any page listener calls `preventDefault()` or stops propagation, Gui leaves
 * the gesture to the page.
 */
function afterPage<K extends keyof WindowEventMap>(
  type: K,
  match: (event: WindowEventMap[K]) => boolean,
  handle: (event: WindowEventMap[K]) => void,
) {
  window.addEventListener(
    type,
    (event) => {
      if (!event.isTrusted || !match(event)) return
      let timer = 0
      const cleanup = () => {
        window.removeEventListener(type, onBubble, false)
        if (timer) {
          window.clearTimeout(timer)
          timer = 0
        }
      }
      const onBubble = (bubbled: WindowEventMap[K]) => {
        if (bubbled !== event) return
        cleanup()
        if (bubbled.defaultPrevented) return
        handle(bubbled)
      }
      window.addEventListener(type, onBubble, { capture: false, passive: false })
      // Clean up after dispatch if a page listener stops propagation before `window` bubble.
      // Must be a macrotask: for trusted events, Chromium drains microtasks between listeners.
      timer = window.setTimeout(cleanup, 0)
    },
    { capture: true, passive: false },
  )
}

afterPage(
  'wheel',
  (event) => event.ctrlKey || event.metaKey,
  (event) => {
    event.preventDefault()
    const deltaY = wheelPixels(event)
    if (!Number.isFinite(deltaY) || deltaY === 0) return
    const wheel: PreviewWheel = {
      deltaY,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      x: event.clientX,
      y: event.clientY,
    }
    ipcRenderer.send(PreviewView.wheel, wheel)
  },
)

// Grabbing cursor applied via `webFrame.insertCSS` while actively dragging (author origin so
// `removeInsertedCSS` removes it cleanly; no DOM node is injected into the page).
const PAN_CURSOR_CSS =
  'html::after { content: ""; position: fixed; inset: 0; z-index: 2147483647; cursor: grabbing !important; }'
let panCursorKey: string | null = null
function showPanCursor() {
  if (!panCursorKey) panCursorKey = webFrame.insertCSS(PAN_CURSOR_CSS, { cssOrigin: 'author' })
}
function clearPanCursor() {
  if (!panCursorKey) return
  webFrame.removeInsertedCSS(panCursorKey)
  panCursorKey = null
}

let panning: { x: number; y: number } | null = null
let middlePointerId: number | null = null
function endPan() {
  clearPanCursor()
  middlePointerId = null
  if (!panning) return
  panning = null
  ipcRenderer.send(PreviewView.pan, { phase: 'end', dx: 0, dy: 0 } satisfies PreviewPan)
}
function clearMiddlePointer(event: PointerEvent) {
  if (event.pointerId === middlePointerId) middlePointerId = null
}

// Libraries like three.js OrbitControls take the middle button in `pointerdown` via
// `setPointerCapture` without calling `preventDefault()`. Track its pointer id so the
// following `mousedown` leaves the drag to the page when an element captured it.
window.addEventListener(
  'pointerdown',
  (event) => {
    if (event.isTrusted && event.button === 1) middlePointerId = event.pointerId
  },
  { capture: true, passive: true },
)
window.addEventListener('pointerup', clearMiddlePointer, { capture: true, passive: true })
window.addEventListener('pointercancel', clearMiddlePointer, { capture: true, passive: true })

afterPage(
  'mousedown',
  (event) => event.button === 1 && !panning,
  (event) => {
    if (panning) return
    const pointerId = middlePointerId
    middlePointerId = null
    if (
      pointerId !== null &&
      event
        .composedPath()
        .some((node) => node instanceof Element && node.hasPointerCapture(pointerId))
    )
      return
    event.preventDefault()
    panning = { x: event.screenX, y: event.screenY }
    ipcRenderer.send(PreviewView.pan, { phase: 'start', dx: 0, dy: 0 } satisfies PreviewPan)
  },
)

window.addEventListener(
  'mousemove',
  (event) => {
    if (!panning) return
    event.preventDefault()
    event.stopImmediatePropagation()
    // The release came where the page didn't hear it (a menu took it, or the button is up).
    if ((event.buttons & 4) === 0) {
      endPan()
      return
    }
    const dx = event.screenX - panning.x
    const dy = event.screenY - panning.y
    if (dx === 0 && dy === 0) return
    showPanCursor()
    panning = { x: event.screenX, y: event.screenY }
    ipcRenderer.send(PreviewView.pan, { phase: 'move', dx, dy } satisfies PreviewPan)
  },
  true,
)

window.addEventListener(
  'mouseup',
  (event) => {
    if (!panning || event.button !== 1) return
    event.preventDefault()
    event.stopImmediatePropagation()
    endPan()
  },
  true,
)

// A middle click on a link would open it in a new tab: let the page handle `auxclick` first,
// then cancel the default action if it didn't.
afterPage(
  'auxclick',
  (event) => event.button === 1,
  (event) => {
    event.preventDefault()
  },
)

// The window or the page going away mid-drag ends it.
window.addEventListener('blur', endPan)
window.addEventListener('pagehide', endPan)

// Rulers and guides (main/guides.ts): guides keep to the page's content as it scrolls, so main
// hears where it's scrolled; and ⇧R, outside the page's text fields, shows or hides them.

let scrollFrame = 0
function sendScroll() {
  scrollFrame = 0
  ipcRenderer.send(PreviewGuides.scroll, window.scrollX, window.scrollY)
}
// The document's own scrolling only: an element's scroll events don't reach the window.
window.addEventListener(
  'scroll',
  () => {
    if (!scrollFrame) scrollFrame = requestAnimationFrame(sendScroll)
  },
  { passive: true },
)
// A new page starts where it is (restored, or at a #fragment), not where the last one was.
window.addEventListener('pageshow', sendScroll)

/** The element that has the keyboard, inside shadow roots too. */
function focused(): Element | null {
  let el = document.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  return el
}

/** What typing goes into: a text field, a select (typing picks an option), editable content. */
function takesTyping(el: Element | null) {
  if (!(el instanceof HTMLElement)) return false
  if (el.isContentEditable || el instanceof HTMLTextAreaElement) return true
  if (el instanceof HTMLSelectElement) return true
  if (!(el instanceof HTMLInputElement)) return false
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(
    el.type,
  )
}

// Main gives the page no more of the menu's keys once it's stuck: one that arrives says it isn't.
window.addEventListener(
  'keydown',
  ({ isTrusted, ctrlKey, metaKey }) => {
    if (isTrusted && (ctrlKey || metaKey)) ipcRenderer.send(PreviewView.keyHeard)
  },
  true,
)
// `document.open` takes every listener away, this one too: then nobody can say that they arrive.
new MutationObserver((changes, observer) => {
  if (!changes.some((change) => change.removedNodes.length)) return
  observer.disconnect()
  ipcRenderer.send(PreviewView.keysUnheard)
}).observe(document, { childList: true })

// Capturing on the window, added before the page's own scripts run, so this hears it first.
window.addEventListener(
  'keydown',
  (event) => {
    if (!event.isTrusted || event.repeat || event.isComposing || editing) return
    if (!isRulersKey(event) || !event.shiftKey || event.metaKey || event.ctrlKey || event.altKey)
      return
    if (takesTyping(focused())) return
    event.preventDefault()
    event.stopImmediatePropagation()
    ipcRenderer.send(PreviewGuides.toggle)
  },
  true,
)
