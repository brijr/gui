import type { WebContents, WebFrameMain } from 'electron'
import { SURFACE } from '../shared/theme'
import { within } from './web-session'

/**
 * Covers form fields in every frame of a recorded website (inputs, textareas, selects,
 * contenteditable, textboxes, open shadow roots, and embedded pages) so what was typed stays
 * out of both the video and the stills, even after the user clicks away. If any frame or field
 * can't be covered (e.g. a cross-origin iframe we can't reach, a closed shadow root with a
 * field, or designMode), `safe` turns false so those frames are left out.
 */

const MASK_WORLD = 'gui-field-mask'
const MASK_ATTR = 'data-gui-field-mask'
const MASK_COLOR = SURFACE.dark
const REFRESH_MS = 250
const STEP_TIMEOUT_MS = 1000

const NON_TEXT_INPUT_TYPES = [
  'button',
  'submit',
  'reset',
  'image',
  'hidden',
  'checkbox',
  'radio',
  'range',
  'color',
]

const INPUT_SELECTOR = `input${NON_TEXT_INPUT_TYPES.map((type) => `:not([type="${type}" i])`).join('')}`
const EDITABLE_SELECTOR = '[contenteditable]:not([contenteditable="false" i])'
const TEXTBOX_SELECTOR = '[role="textbox"]'

const COVERED_SELECTORS = [
  INPUT_SELECTOR,
  'textarea',
  'select',
  EDITABLE_SELECTOR,
  `${EDITABLE_SELECTOR} *`,
  TEXTBOX_SELECTOR,
  `${TEXTBOX_SELECTOR} *`,
]

const HIDDEN_TEXT = [
  'color: transparent !important',
  '-webkit-text-fill-color: transparent !important',
  '-webkit-text-stroke: 0 transparent !important',
  'caret-color: transparent !important',
  'text-shadow: none !important',
  'text-decoration: none !important',
].join('; ')

const SOLID_COVER = [
  HIDDEN_TEXT,
  `background-color: ${MASK_COLOR} !important`,
  'background-image: none !important',
  `box-shadow: 0 0 0 1000px ${MASK_COLOR} inset !important`,
].join('; ')

/**
 * Injected with `cssOrigin: 'user'` on the main frame (cannot be seen, removed, or overridden
 * by author `!important` rules) and inside a `<style>` element in subframes and open shadow
 * roots.
 */
export const FIELD_MASK_CSS = [
  `${COVERED_SELECTORS.join(', ')} { ${SOLID_COVER}; }`,
  `${COVERED_SELECTORS.flatMap((s) => [`${s}::before`, `${s}::after`]).join(', ')} { ${SOLID_COVER}; opacity: 0 !important; }`,
  `${INPUT_SELECTOR}::placeholder, textarea::placeholder, ${INPUT_SELECTOR}::file-selector-button { ${HIDDEN_TEXT}; opacity: 0 !important; }`,
  `${INPUT_SELECTOR}:-webkit-autofill, textarea:-webkit-autofill, select:-webkit-autofill { ${SOLID_COVER}; }`,
  `${COVERED_SELECTORS.map((s) => `${s}::selection`).join(', ')} { background: ${MASK_COLOR} !important; color: transparent !important; }`,
].join('\n')

/** Builds the isolated-world script that masks open shadow roots and (on subframes) the document. */
function buildFrameMaskScript(injectDocumentStyle: boolean) {
  return `(() => {
    const ATTR = ${JSON.stringify(MASK_ATTR)}
    const CSS_TEXT = ${JSON.stringify(FIELD_MASK_CSS)}
    const INJECT_DOC = ${JSON.stringify(injectDocumentStyle)}
    const ensureStyle = (root, verify = false) => {
      if (!root) return false
      const target = root === document ? (document.head || document.documentElement) : root
      if (!target) return false
      const selector = 'style[' + ATTR + ']'
      let style = target.querySelector(selector) || (root === document ? document.querySelector(selector) : null)
      const intact = Boolean(
        style && style.isConnected && style.textContent === CSS_TEXT && (!style.sheet || !style.sheet.disabled),
      )
      if (!style) {
        style = document.createElement('style')
        style.setAttribute(ATTR, '')
        style.textContent = CSS_TEXT
        target.appendChild(style)
      } else {
        if (style.textContent !== CSS_TEXT) style.textContent = CSS_TEXT
        if (style.sheet) style.sheet.disabled = false
      }
      if (verify && !intact) return false
      return Boolean(style.isConnected && (!style.sheet || !style.sheet.disabled))
    }
    const appliedRoots = new WeakSet()
    const existing = globalThis.__guiFieldMask
    if (existing) return existing.check()
    const observed = new WeakSet()
    const observers = []
    let stopped = false
    const ensureTracked = (root, verify) => {
      const had = appliedRoots.has(root)
      const ok = ensureStyle(root, verify && had)
      appliedRoots.add(root)
      return ok
    }
    const watch = (root) => {
      if (!root || observed.has(root)) return
      observed.add(root)
      const observer = new MutationObserver((records) => {
        if (stopped) return
        if (root !== document || INJECT_DOC) ensureTracked(root, false)
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node && node.nodeType === 1) scan(node, false)
          }
        }
      })
      try {
        observer.observe(root === document ? document.documentElement : root, { childList: true, subtree: true })
        observers.push(observer)
      } catch {}
    }
    const scan = (node, verify) => {
      if (!node || node.nodeType !== 1) return true
      let ok = true
      const shadow = node.shadowRoot
      if (shadow) {
        if (!ensureTracked(shadow, verify)) ok = false
        watch(shadow)
        if (!scanTree(shadow, verify)) ok = false
      }
      for (const el of node.querySelectorAll?.('*') ?? []) {
        const sr = el.shadowRoot
        if (sr) {
          if (!ensureTracked(sr, verify)) ok = false
          watch(sr)
          if (!scanTree(sr, verify)) ok = false
        }
      }
      return ok
    }
    const scanTree = (root, verify) => {
      let ok = true
      for (const el of root.querySelectorAll?.('*') ?? []) {
        const sr = el.shadowRoot
        if (sr) {
          if (!ensureTracked(sr, verify)) ok = false
          watch(sr)
          if (!scanTree(sr, verify)) ok = false
        }
      }
      return ok
    }
    const FIELD_SELECTOR = ${JSON.stringify(COVERED_SELECTORS.join(', '))}
    const fieldsCovered = (root) => {
      for (const el of root.querySelectorAll?.(FIELD_SELECTOR) ?? []) {
        const rect = el.getBoundingClientRect?.()
        if (!rect || (!rect.width && !rect.height)) continue
        const style = getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') continue
        if (style.color !== 'rgba(0, 0, 0, 0)' || (style.webkitTextFillColor && style.webkitTextFillColor !== 'rgba(0, 0, 0, 0)'))
          return false
      }
      for (const el of root.querySelectorAll?.('*') ?? []) {
        if (el.shadowRoot && !fieldsCovered(el.shadowRoot)) return false
      }
      return true
    }
    const check = () => {
      if (stopped) return { ok: false, reason: 'stopped' }
      if (!document.documentElement) return { ok: false, reason: 'no-document' }
      if (document.designMode === 'on') return { ok: false, reason: 'design-mode' }
      if (INJECT_DOC && !ensureTracked(document, true)) return { ok: false, reason: 'style-tampered' }
      if (!scanTree(document, true)) return { ok: false, reason: 'shadow-style-tampered' }
      if (INJECT_DOC && !fieldsCovered(document)) return { ok: false, reason: 'field-not-covered' }
      watch(document)
      return { ok: true }
    }
    globalThis.__guiFieldMask = {
      check,
      stop() {
        stopped = true
        for (const observer of observers) observer.disconnect()
        observers.length = 0
        for (const el of document.querySelectorAll('style[' + ATTR + ']')) el.remove()
        for (const el of document.querySelectorAll('*')) {
          if (el.shadowRoot) {
            for (const s of el.shadowRoot.querySelectorAll('style[' + ATTR + ']')) s.remove()
          }
        }
      },
    }
    return check()
  })()`
}

const MAIN_FRAME_MASK_SCRIPT = buildFrameMaskScript(false)
const SUBFRAME_MASK_SCRIPT = buildFrameMaskScript(true)

/** Minimal shape of a CDP `DOM.Node` needed to detect closed shadow DOM fields. */
export interface CdpDomNode {
  nodeName?: string
  attributes?: string[]
  childNodeCount?: number
  children?: CdpDomNode[]
  shadowRoots?: CdpDomNode[]
  shadowRootType?: string
  contentDocument?: CdpDomNode
}

function getAttr(node: CdpDomNode, name: string): string | null {
  const attrs = node.attributes
  if (!attrs) return null
  const lower = name.toLowerCase()
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i]?.toLowerCase() === lower) return attrs[i + 1] ?? ''
  }
  return null
}

function isFieldNode(node: CdpDomNode): boolean {
  const tag = node.nodeName?.toUpperCase()
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag === 'INPUT') {
    const type = (getAttr(node, 'type') ?? 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.includes(type)
  }
  const editable = getAttr(node, 'contenteditable')
  if (editable !== null && editable.toLowerCase() !== 'false') return true
  const role = getAttr(node, 'role')
  return role !== null && role.toLowerCase() === 'textbox'
}

/**
 * True when any closed shadow root in the pierced DOM tree contains a form field or has
 * uninspected children, meaning CSS/JS masking can't confirm that field is covered.
 */
export function hasClosedShadowField(root: CdpDomNode | null | undefined): boolean {
  if (!root) return false
  const stack: { node: CdpDomNode; inClosedShadow: boolean }[] = [
    { node: root, inClosedShadow: false },
  ]
  while (stack.length) {
    const current = stack.pop()
    if (!current) continue
    const { node, inClosedShadow } = current
    if (inClosedShadow) {
      if (isFieldNode(node)) return true
      if ((node.childNodeCount ?? 0) > 0 && !node.children?.length) return true
    }
    if (node.shadowRoots) {
      for (const shadow of node.shadowRoots) {
        const closed = inClosedShadow || shadow.shadowRootType === 'closed'
        stack.push({ node: shadow, inClosedShadow: closed })
      }
    }
    if (node.contentDocument) stack.push({ node: node.contentDocument, inClosedShadow })
    if (node.children) {
      for (const child of node.children) stack.push({ node: child, inClosedShadow })
    }
  }
  return false
}

interface CdpFrameTree {
  frame: { id: string }
  childFrames?: CdpFrameTree[]
}

function flattenFrameTree(tree: CdpFrameTree): { id: string; isMain: boolean }[] {
  const out: { id: string; isMain: boolean }[] = []
  const walk = (node: CdpFrameTree, isMain: boolean) => {
    out.push({ id: node.frame.id, isMain })
    for (const child of node.childFrames ?? []) walk(child, false)
  }
  walk(tree, true)
  return out
}

function liveSubtreeCount(wc: WebContents): number | null {
  try {
    const frames: WebFrameMain[] | undefined = wc.mainFrame?.framesInSubtree
    if (!Array.isArray(frames)) return null
    return frames.filter((frame) => !frame.detached).length
  } catch {
    return null
  }
}

/**
 * Masks form fields across every frame of a website `WebContents` while it is recorded,
 * flipping `safe` to false whenever a frame is navigating, unreachable, or has an uncoverable
 * field so those video frames and stills are dropped.
 */
export class WebsiteFieldMask {
  private _safe = false
  private _dropped = 0
  private cssKey: string | null = null
  private cssGeneration = 0
  private refreshing: Promise<void> | null = null
  private refreshAgain = false
  private stopped = false
  private ownsDebugger = false
  private readonly timer: NodeJS.Timeout
  private readonly initial: Promise<void>
  private readonly worlds = new Map<string, number>()

  private readonly onStartNav = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (details.isSameDocument) return
    // Bump generation for subframe navigations too so an in-flight applyAll can't re-enable safe.
    this.cssGeneration++
    if (details.isMainFrame) {
      // Main-frame navigation drops Electron's inserted user CSS.
      this.cssKey = null
      this.worlds.clear()
    }
    this.setSafe(false)
  }

  private readonly onFrameChange = () => {
    if (!this.stopped) void this.refresh()
  }

  constructor(
    private readonly wc: WebContents,
    private readonly onChange: (safe: boolean) => void = () => {},
  ) {
    if (!wc.isDestroyed()) {
      wc.on('did-start-navigation', this.onStartNav)
      wc.on('dom-ready', this.onFrameChange)
      wc.on('did-frame-finish-load', this.onFrameChange)
      wc.on('did-frame-navigate', this.onFrameChange)
      wc.on('did-finish-load', this.onFrameChange)
    }
    this.initial = this.refresh()
    this.timer = setInterval(() => {
      if (!this.stopped) void this.refresh()
    }, REFRESH_MS)
  }

  /** Resolves after the first masking attempt completes (whether safe or dropped). */
  ready() {
    return this.initial
  }

  /** True only when every frame in the page is confirmed masked with no uncoverable fields. */
  get safe() {
    return !this.stopped && this._safe
  }

  /** Number of stills dropped because a frame or field couldn't be covered. */
  get dropped() {
    return this._dropped
  }

  recordDrop() {
    this._dropped++
  }

  dispose() {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    this.setSafe(false)
    if (!this.wc.isDestroyed()) {
      this.wc.off('did-start-navigation', this.onStartNav)
      this.wc.off('dom-ready', this.onFrameChange)
      this.wc.off('did-frame-finish-load', this.onFrameChange)
      this.wc.off('did-frame-navigate', this.onFrameChange)
      this.wc.off('did-finish-load', this.onFrameChange)
      if (this.cssKey) {
        const key = this.cssKey
        this.cssKey = null
        void this.wc.removeInsertedCSS(key).catch(() => undefined)
      }
      for (const contextId of this.worlds.values()) {
        void this.cmd('Runtime.evaluate', {
          contextId,
          expression: 'globalThis.__guiFieldMask?.stop(); delete globalThis.__guiFieldMask',
        }).catch(() => undefined)
      }
      this.worlds.clear()
      if (this.ownsDebugger && this.wc.debugger.isAttached()) {
        try {
          this.wc.debugger.detach()
        } catch {}
      }
    }
  }

  private setSafe(next: boolean) {
    if (this._safe === next) return
    this._safe = next
    this.onChange(next)
  }

  private ensureDebugger(): boolean {
    if (this.wc.isDestroyed()) return false
    try {
      if (!this.wc.debugger.isAttached()) {
        this.wc.debugger.attach('1.3')
        this.ownsDebugger = true
      }
      return true
    } catch {
      return false
    }
  }

  private async cmd<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.wc.isDestroyed()) throw new Error('WebContents destroyed.')
    return (await within(
      this.wc.debugger.sendCommand(method, params) as Promise<T>,
      STEP_TIMEOUT_MS,
    )) as T
  }

  private refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.refreshing) {
      this.refreshAgain = true
      return this.refreshing
    }
    const run = async () => {
      try {
        do {
          this.refreshAgain = false
          const ok = await within(this.applyAll(), STEP_TIMEOUT_MS).catch(() => false)
          if (!this.stopped) this.setSafe(ok === true)
        } while (this.refreshAgain && !this.stopped)
      } finally {
        this.refreshing = null
      }
    }
    this.refreshing = run()
    return this.refreshing
  }

  private async ensureMainCss(): Promise<boolean> {
    if (this.cssKey) return true
    const generation = this.cssGeneration
    try {
      const key = await this.wc.insertCSS(FIELD_MASK_CSS, { cssOrigin: 'user' })
      if (this.stopped || generation !== this.cssGeneration) {
        void this.wc.removeInsertedCSS(key).catch(() => undefined)
        return false
      }
      this.cssKey = key
      return true
    } catch {
      return false
    }
  }

  private async applyAll(): Promise<boolean> {
    if (this.stopped || this.wc.isDestroyed()) return false
    if (!(await this.ensureMainCss())) return false
    if (!this.ensureDebugger()) return false
    const generation = this.cssGeneration
    try {
      const { frameTree } = await this.cmd<{ frameTree: CdpFrameTree }>('Page.getFrameTree')
      const frames = flattenFrameTree(frameTree)
      const liveIds = new Set(frames.map((frame) => frame.id))
      for (const id of this.worlds.keys()) {
        if (!liveIds.has(id)) this.worlds.delete(id)
      }
      // Cross-origin OOPIFs appear in `framesInSubtree` even when absent from the main target's
      // `Page.getFrameTree`. Fail closed whenever any live frame is unreachable.
      const totalLive = liveSubtreeCount(this.wc)
      if (totalLive !== null && frames.length < totalLive) return false
      for (const frame of frames) {
        if (this.stopped || generation !== this.cssGeneration) return false
        const ok = await this.maskFrame(frame.id, frame.isMain)
        if (!ok) return false
      }
      const { root } = await this.cmd<{ root: CdpDomNode }>('DOM.getDocument', {
        depth: -1,
        pierce: true,
      })
      if (hasClosedShadowField(root)) return false
      return !this.stopped && generation === this.cssGeneration
    } catch {
      return false
    }
  }

  private async maskFrame(frameId: string, isMain: boolean): Promise<boolean> {
    const script = isMain ? MAIN_FRAME_MASK_SCRIPT : SUBFRAME_MASK_SCRIPT
    let contextId = this.worlds.get(frameId)
    for (let attempt = 0; attempt < 2; attempt++) {
      if (contextId === undefined) {
        try {
          const created = await this.cmd<{ executionContextId: number }>(
            'Page.createIsolatedWorld',
            { frameId, worldName: MASK_WORLD },
          )
          contextId = created.executionContextId
          this.worlds.set(frameId, contextId)
        } catch {
          return false
        }
      }
      try {
        const result = await this.cmd<{
          result?: { value?: { ok?: unknown } }
          exceptionDetails?: unknown
        }>('Runtime.evaluate', {
          contextId,
          expression: script,
          returnByValue: true,
        })
        if (result.exceptionDetails) {
          this.worlds.delete(frameId)
          contextId = undefined
          continue
        }
        return result.result?.value?.ok === true
      } catch {
        this.worlds.delete(frameId)
        contextId = undefined
      }
    }
    return false
  }
}
