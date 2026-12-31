import { FitAddon, Ghostty, type ITheme, Terminal } from 'ghostty-web'
import { TERMINAL_SCROLLBACK_BYTES } from '../../../shared/bounded'
import type { TextMatch } from '../../../shared/find'
import { IS_MAC, IS_WINDOWS } from '../../../shared/platform'
import { isAppKeyInTerminal } from '../../../shared/shortcuts'
import { reportError } from '../lib/crash-reports'
import wasmUrl from './ghostty-vt.wasm?url'
import { guardGhosttyWrites } from './ghostty-write'
import {
  allLines,
  cellsOf,
  mendGhosttyText,
  type Selection,
  type TerminalLine,
} from './terminal-text'

// Ghostty's terminal, compiled to WebAssembly: loaded once, with the module that draws the
// drawer's terminals. It measures the mono font as it draws, so that loads first too. The file
// is ours, not the package's: the same source, built to throw where that one hangs
// (scripts/build-ghostty.ts).
const [wasm] = await Promise.all([
  fetch(wasmUrl)
    .then((response) => response.arrayBuffer())
    .then((bytes) => WebAssembly.compile(bytes)),
  document.fonts.ready,
])
guardGhosttyWrites()
mendGhosttyText()

/**
 * Past this, a terminal is made again from main's output (`drawOutput`). Its WebAssembly
 * memory only grows, and Ghostty 0.4 leaks in it: a few KB a line once the lines it keeps have
 * more than about a hundred distinct colors (syntax-highlighted diffs, an agent's output); a
 * dev server's colorful log reaches 100 MB in 40,000 lines. At 2 GB its pointers turn negative
 * in JavaScript and no write can go in. A terminal needs a few MB.
 */
const MAX_TERMINAL_MEMORY = 128 * 1024 * 1024

/** How long a terminal draws every frame after something but output changed it, in ms. */
const AWAKE_MS = 500
/** How often a terminal at rest still looks for a change nothing told it of, in ms. */
const GLANCE_MS = 1000

/** How often a terminal still resizing tells its program its new size (`resize`), in ms. */
const REPORT_MS = 100
/** How long after the element last resized a terminal fits it once more, in ms (`resize`). */
const SETTLE_MS = 120

/**
 * A Ghostty of the terminal's own, so that what it leaks goes with it: one shared by every
 * terminal the window ever made would only grow.
 */
function ownGhostty() {
  const instance: WebAssembly.Instance = new WebAssembly.Instance(wasm, {
    env: {
      // As Ghostty.load has it: what Ghostty logs, to the console. Not each time it makes room
      // for more colors, which is news only when built safe.
      log: (at: number, length: number) => {
        const text = new TextDecoder().decode(new Uint8Array(memory().buffer, at, length))
        if (!text.startsWith('info')) console.log('[ghostty-vt]', text)
      },
    },
  })
  const memory = () => instance.exports.memory as WebAssembly.Memory
  return { ghostty: new Ghostty(instance), memory }
}

function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

/**
 * The colors, from the design tokens of the current appearance. Ghostty takes them when the
 * terminal is made, so a terminal is made again when the appearance changes
 * (`useAppearance`). Its palette is readable on --canvas as it is: Ghostty doesn't lift
 * colors to a contrast the way xterm.js did.
 */
function terminalTheme(interactive: boolean): ITheme {
  return {
    background: cssVar('--canvas'),
    foreground: cssVar('--fg'),
    // Read-only output has no cursor to show.
    cursor: cssVar(interactive ? '--fg' : '--canvas'),
    cursorAccent: cssVar('--canvas'),
    selectionBackground: cssVar('--selection'),
    black: cssVar('--terminal-black'),
    red: cssVar('--terminal-red'),
    green: cssVar('--terminal-green'),
    yellow: cssVar('--terminal-yellow'),
    blue: cssVar('--terminal-blue'),
    magenta: cssVar('--terminal-magenta'),
    cyan: cssVar('--terminal-cyan'),
    white: cssVar('--terminal-white'),
    brightBlack: cssVar('--terminal-bright-black'),
    brightRed: cssVar('--terminal-bright-red'),
    brightGreen: cssVar('--terminal-bright-green'),
    brightYellow: cssVar('--terminal-bright-yellow'),
    brightBlue: cssVar('--terminal-bright-blue'),
    brightMagenta: cssVar('--terminal-bright-magenta'),
    brightCyan: cssVar('--terminal-bright-cyan'),
    brightWhite: cssVar('--terminal-bright-white'),
  }
}

type Keys = (event: KeyboardEvent) => void
/** Ghostty's own listeners for what's typed, which it keeps private. */
interface Listeners {
  keydownListener: Keys | null
  compositionEndListener: ((event: { data: string }) => void) | null
}

/** What a terminal's host shows, for tests and tools to read: whether it draws, and its text. */
const hosts = new WeakMap<Element, { rendering: () => boolean; text: () => string }>()
/**
 * One getter for every host, reading `hosts`: V8 keeps a property's first getter in a shape
 * other elements share, and one that closed over a terminal would keep it and its Ghostty.
 */
const HOST_PROPERTIES: PropertyDescriptorMap = {
  terminalRendering: {
    configurable: true,
    get(this: Element) {
      return hosts.get(this)?.rendering() ?? false
    },
  },
  // Its pixels are on a canvas; this is its text.
  terminalText: {
    configurable: true,
    get(this: Element) {
      return hosts.get(this)?.text() ?? ''
    },
  },
}

interface TerminalOptions {
  /** A shell: takes keystrokes and shows its cursor. Otherwise read-only output. */
  interactive: boolean
  /** The element resized: the size in characters that fits it now */
  onResize: (cols: number, rows: number) => void
  /** Ghostty couldn't fit its lines to a new size, and is of no more use: make another */
  onBroken?: () => void
  /** A ⌘ key the view handles itself (true), before the app's menu would */
  onCommand?: (event: KeyboardEvent) => boolean
}

/**
 * A Ghostty terminal in `el`, in the mono font and the token colors of the current
 * appearance, fitted to the element as it resizes. The drawer's dev server output and
 * terminals both draw with it.
 */
export function mountTerminal(
  el: HTMLElement,
  { interactive, onResize, onBroken, onCommand }: TerminalOptions,
) {
  const { ghostty, memory } = ownGhostty()
  const term = new Terminal({
    ghostty,
    fontFamily: cssVar('--font-mono'),
    fontSize: Number.parseFloat(cssVar('--text-small')),
    disableStdin: !interactive,
    cursorStyle: interactive ? 'block' : 'bar',
    scrollback: TERMINAL_SCROLLBACK_BYTES,
    theme: terminalTheme(interactive),
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  // Ghostty takes the keyboard as it opens. The drawer gives it to a terminal when asked
  // (`useFocus`); one made again (new colors, a new Ghostty) keeps it only if it had it.
  const focus = term.focus
  term.focus = () => {}
  const releaseListeners = listenersAdded([document, el], () => term.open(el))
  term.focus = focus
  const word = composeAtCursor(el, term)
  const held = holdParts(el, term)
  // Ghostty exposes these only at runtime. Own the loop so hidden terminals keep
  // parsing output without scheduling canvas work (including indirect restarts).
  const loop = term as unknown as {
    animationFrameId: number | null
    startRenderLoop: () => void
  }
  const start = loop.startRenderLoop.bind(term)
  let paused = false
  let disposed = false
  // Ghostty's own loop draws every frame for as long as the terminal is open, changed or not.
  // This one draws output once, in the next frame, and every frame for AWAKE_MS after any other
  // change. It only ever rests right after drawing: in a covered window, where frames don't
  // come, it waits for one. At rest it draws a frame every GLANCE_MS, so a change that didn't
  // wake it still shows.
  let awakeUntil = 0
  let glance: ReturnType<typeof setTimeout> | undefined
  const cancelFrame = () => {
    if (loop.animationFrameId !== null) cancelAnimationFrame(loop.animationFrameId)
    loop.animationFrameId = null
  }
  const askForFrame = () => {
    if (!paused && !disposed) loop.animationFrameId ??= requestAnimationFrame(frame)
  }
  const frame = () => {
    loop.animationFrameId = null
    // Draws, and asks for Ghostty's next frame, in place of which this asks for its own.
    start()
    cancelFrame()
    word.follow()
    clearTimeout(glance)
    if (performance.now() < awakeUntil) askForFrame()
    else glance = setTimeout(askForFrame, GLANCE_MS)
  }
  const wake = () => {
    awakeUntil = performance.now() + AWAKE_MS
    askForFrame()
  }
  loop.startRenderLoop = () => {
    if (paused || disposed || loop.animationFrameId !== null) return
    awakeUntil = performance.now() + AWAKE_MS
    frame()
  }
  const pause = () => {
    paused = true
    clearTimeout(glance)
    cancelFrame()
  }
  // All that Ghostty draws from. The scrollbar's fade isn't here: it draws its own frames.
  const parts = term as unknown as Record<'renderer' | 'selectionManager', object> & {
    wasmTerm: { free: () => void }
  }
  // Its memory goes with it (`ownGhostty`). One that failed would throw at being freed.
  parts.wasmTerm.free = () => {}
  // Ghostty has read all of a write when it returns, so the next frame shows all of it.
  onCall(parts.wasmTerm, 'write', askForFrame)
  onCall(parts.renderer, 'setHoveredHyperlinkId', wake)
  onCall(parts.renderer, 'setHoveredLinkRange', wake)
  onCall(parts.selectionManager, 'requestRender', wake)
  term.onScroll(wake)
  term.onResize(wake)
  // In place of the loop Ghostty started as it opened.
  cancelFrame()
  wake()
  hosts.set(el, { rendering: () => !paused, text: () => screenText(term) })
  Object.defineProperties(el, HOST_PROPERTIES)

  // ⌘ keys are the app's, as in Terminal. Ghostty would type them and keep them from the menu,
  // so its listener never hears them; they go on, unhandled, to the page and the menu. Not ⌘C
  // and ⌘V, which it leaves to Edit → Copy and Paste.
  const { inputHandler: input } = term as unknown as { inputHandler?: Listeners }
  const ghosttyKeys = input?.keydownListener
  const ghosttyComposed = input?.compositionEndListener
  if (!input || !ghosttyKeys || !ghosttyComposed) {
    throw new Error('ghostty-web: no key and composition listeners to wrap')
  }
  /** Ctrl+C copied, and is still held down. */
  let copying = false
  /**
   * Windows: Ctrl+C copies the text selected, and lets go of it, as in Windows' own terminals;
   * pressed again it stops the program. Only for text in sight: with a selection long scrolled
   * away, or of nothing but blanks, it's meant for the program.
   */
  const copiesSelection = (event: KeyboardEvent) => {
    if (event.code !== 'KeyC' || !event.ctrlKey || event.shiftKey || event.altKey) return false
    if (event.repeat) return copying
    copying = !!term.getSelectionPosition() && term.hasSelection() && !!term.getSelection().trim()
    if (!copying) return false
    document.execCommand('copy')
    term.clearSelection()
    return true
  }
  const type = (text: string) => term.input(text, true)
  const keys: Keys = (event) => {
    // A tab's key goes on to the menu too, though it isn't a ⌘ key on Linux; so does a
    // viewport's on a Mac. Any key Ghostty types, it preventDefaults, and the menu only hears
    // keys the page left unhandled, so on Linux Alt+1 to Alt+4 stay the shell's.
    if (isAppKeyInTerminal(event)) return
    const character = characterWithAlt(event)
    if (character) {
      type(character)
      return event.preventDefault()
    }
    if (!IS_MAC) {
      if (IS_WINDOWS && copiesSelection(event)) return event.preventDefault()
      if (!event.ctrlKey || !event.shiftKey) return ghosttyKeys(event)
      if (event.code === 'KeyC') {
        event.preventDefault()
        document.execCommand('copy')
        return
      }
      if (event.code === 'KeyV') return
    } else if (!event.metaKey || event.code === 'KeyC' || event.code === 'KeyV') {
      return ghosttyKeys(event)
    }
    if (onCommand?.(event)) return event.preventDefault()
    // Edit → Select All selects the terminal's text, as it did the page's.
    if (event.code === 'KeyA') term.selectAll()
  }
  el.removeEventListener('keydown', ghosttyKeys)
  el.addEventListener('keydown', keys)
  // Ghostty's dispose takes it off.
  input.keydownListener = keys
  // Text no key typed. Nobody pressed Return in it either, so it never runs a line: more than one
  // goes in as a paste does if the program asked for its marks, and else on one line.
  const insert = (text: string) => {
    if (term.hasBracketedPaste() && /[\r\n]/.test(text)) return term.paste(betweenMarks(text))
    const line = text.replace(/[\t-\r]+/g, ' ').replace(CONTROLS, '')
    if (line) type(line)
  }
  // An emoji from the system's picker, dictation, the syllables some Korean input methods put in.
  // Ghostty keeps it out of the page and drops it. A key it typed never gets here, nor does
  // composed text. But on Windows one key can put in two characters, as x does after a dead ´,
  // and Ghostty has typed the x by then.
  const inserted = (event: InputEvent) => {
    if (IS_WINDOWS || event.isComposing || event.inputType !== 'insertText') return
    if (event.data) insert(event.data)
  }
  el.addEventListener('beforeinput', inserted)
  // Composed text, which Ghostty would type as it is; it still takes the word off the page.
  const composed = (event: { data: string }) => {
    ghosttyComposed({ data: '' })
    insert(event.data)
  }
  el.removeEventListener('compositionend', ghosttyComposed)
  el.addEventListener('compositionend', composed)
  // Ghostty's dispose takes it off.
  input.compositionEndListener = composed
  // Edit → Copy copies what's selected in it.
  const copy = (event: ClipboardEvent) => {
    if (!term.hasSelection()) return
    event.clipboardData?.setData('text/plain', term.getSelection())
    event.preventDefault()
  }
  el.addEventListener('copy', copy)
  // Every paste, before Ghostty hears of it: it would type the text as it is, and a shell would
  // run each line of it. Its own `paste` puts the marks around it that a program asked for.
  const paste = (event: ClipboardEvent) => {
    event.preventDefault()
    event.stopImmediatePropagation()
    const text = event.clipboardData?.getData('text/plain') ?? ''
    const pasted = term.hasBracketedPaste() ? betweenMarks(text) : text
    if (pasted) term.paste(pasted)
  }
  el.addEventListener('paste', paste, { capture: true })

  let reportedCols = -1
  let reportedRows = -1
  let reportedAt = Number.NEGATIVE_INFINITY
  let reportTimer: ReturnType<typeof setTimeout> | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  const report = () => {
    clearTimeout(reportTimer)
    reportTimer = undefined
    if (disposed || (term.cols === reportedCols && term.rows === reportedRows)) return
    reportedCols = term.cols
    reportedRows = term.rows
    reportedAt = performance.now()
    onResize(term.cols, term.rows)
  }
  let broken = false
  const fitToElement = () => {
    if (broken) return
    try {
      fit.fit()
    } catch (error) {
      broken = true
      pause()
      reportError(error)
      onBroken?.()
    }
  }
  const resize = () => {
    // Closed, or not laid out yet: it keeps the size it had.
    if (el.clientHeight < 20) return
    // The grid follows the element every frame; the program in it hears of a new size at most
    // every REPORT_MS while it keeps changing (the drawer's edge dragged), and once more for
    // where it ends, so a full-screen program redraws at the size it's left at.
    fitToElement()
    const wait = REPORT_MS - (performance.now() - reportedAt)
    if (wait <= 0) report()
    else reportTimer ??= setTimeout(report, wait)
    // The fit addon ignores a fit within 50ms of its last resize, so the last of a quick run
    // can be dropped: once the element stops changing, fit it again and say where it ended.
    clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      if (disposed || el.clientHeight < 20) return
      fitToElement()
      report()
    }, SETTLE_MS)
  }
  const observer = new ResizeObserver(resize)
  observer.observe(el)

  return {
    term,
    // Main keeps what comes meanwhile, for the one made in its place.
    write: (data: string) => {
      if (!broken) term.write(data)
    },
    outgrown: () => memory().buffer.byteLength > MAX_TERMINAL_MEMORY,
    pause,
    resume() {
      if (disposed) return
      paused = false
      resize()
      loop.startRenderLoop()
    },
    dispose() {
      disposed = true
      pause()
      clearTimeout(reportTimer)
      clearTimeout(settleTimer)
      observer.disconnect()
      el.removeEventListener('copy', copy)
      el.removeEventListener('beforeinput', inserted)
      held.disconnect()
      word.dispose()
      el.removeEventListener('paste', paste, { capture: true })
      hosts.delete(el)
      delete (el as { terminalText?: string }).terminalText
      delete (el as { terminalRendering?: boolean }).terminalRendering
      term.dispose()
      releaseListeners()
    },
  }
}

/**
 * Shows a word being composed (Japanese, Chinese, Korean, a dead key) at the cursor, where the
 * input method then opens its list too. It's the page's own text and comes after the canvas, in
 * the bottom left corner: so the two share a line, on which the canvas gives up the room below
 * the cursor's row and right of its column. `composing` in styles.css covers what the canvas shows there.
 */
function composeAtCursor(el: HTMLElement, term: Terminal) {
  const { canvas, renderer, wasmTerm } = term as unknown as {
    canvas: HTMLCanvasElement
    renderer: { getMetrics(): { width: number; height: number } }
    wasmTerm: { getCursor(): { x: number; y: number } }
  }
  // Made again in the middle of a word, the word is there already.
  el.prepend(canvas)
  let composing = false
  const place = () => {
    if (!composing) return
    const { width, height } = renderer.getMetrics()
    const { x, y } = wasmTerm.getCursor()
    canvas.style.display = 'inline-block'
    canvas.style.verticalAlign = 'bottom'
    canvas.style.marginBottom = `${(y + 1) * height - canvas.clientHeight}px`
    canvas.style.marginRight = `${x * width - canvas.clientWidth}px`
    el.style.font = `${term.options.fontSize}px/${height}px ${term.options.fontFamily}`
    el.style.wordBreak = 'break-all'
    // A click left of the middle puts the caret, and so the word, before the canvas.
    if (el.firstChild !== canvas) el.prepend(canvas)
    const range = new Range()
    range.selectNodeContents(el)
    CSS.highlights.set('composing', new Highlight(range))
  }
  const begin = () => {
    composing = true
    // Edit → Select All selects the canvas in the page too, and the word would take its place, which
    // ends the page. What's selected in the terminal is Ghostty's to keep.
    const selected = getSelection()
    if (selected?.type === 'Range') selected.collapse(el, el.childNodes.length)
    // As a key does, once the shell answers it.
    term.scrollToBottom()
    place()
  }
  const done = () => {
    composing = false
    canvas.style.display = 'block'
    canvas.style.margin = canvas.style.verticalAlign = ''
    el.style.font = el.style.wordBreak = ''
    // The page leaves one in the place of a word given up.
    for (const br of el.querySelectorAll('br')) br.remove()
    CSS.highlights.delete('composing')
  }
  el.addEventListener('compositionstart', begin)
  // Each change to the word, once it's on the page.
  el.addEventListener('input', place)
  el.addEventListener('compositionend', done)
  // Before the page shows the canvas in its new size.
  term.onResize(place)
  return {
    /** After a draw: output can have moved the cursor. */
    follow: place,
    dispose() {
      el.removeEventListener('compositionstart', begin)
      el.removeEventListener('input', place)
      el.removeEventListener('compositionend', done)
      done()
    },
  }
}

/**
 * Keeps Ghostty's own elements in `el`, which is a text field to other programs: dictation or a
 * screen reader that sets its text replaces all that's in it, and the terminal would stay blank.
 * That text goes no further. It's what the whole field should read, which for a shell is nothing
 * to type: dictation sets it again, longer, with every word.
 */
function holdParts(el: HTMLElement, term: Terminal) {
  const { canvas, textarea } = term as unknown as Record<'canvas' | 'textarea', HTMLElement>
  const observer = new MutationObserver(() => {
    // A word being composed (`composeAtCursor`) is there beside it.
    if (canvas.parentNode === el) return
    el.replaceChildren(canvas, textarea)
  })
  observer.observe(el, { childList: true })
  return observer
}

/**
 * What a character's key types with Alt (Option) held, where Ghostty would lose the letter or the
 * Alt. On a Mac that's the character itself: ł on a Polish keyboard, … on most; Ghostty types
 * the ASCII ones, and ⌥Space, a space no shell takes for one, stays nothing. Elsewhere it's Alt,
 * which a shell hears as ESC and the character in one piece: apart, ESC is a key of its own, which
 * clears PowerShell's line. Not the keypad's on Windows, where Alt+0233 is é.
 */
function characterWithAlt(event: KeyboardEvent) {
  const { key, code, altKey, ctrlKey, metaKey, isComposing, keyCode } = event
  if (!altKey || ctrlKey || metaKey || key.length !== 1) return null
  // An input method has it (229): what it makes of it comes as text.
  if (isComposing || keyCode === 229) return null
  if (IS_MAC) return key > '\xa0' ? key : null
  return IS_WINDOWS && code.startsWith('Numpad') ? null : `\x1b${key}`
}

/** The control characters but white space: to a shell they're keys, as ⌃C is. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters
const CONTROLS = /[\x00-\x08\x0e-\x1f\x7f-\x9f]/g

/**
 * `text` as it goes between the marks of a paste: a line ends as Return does, and nothing in it
 * can end the paste early, so that what follows would count as typed. That's the end mark, and
 * the control characters a terminal acts on itself (⌃C, ⌃D, ⌃Z); tabs stay.
 */
function betweenMarks(text: string) {
  return text.replaceAll('\x1b[201~', '').replace(/\r?\n/g, '\r').replace(CONTROLS, '')
}

/** Calls `heard` each time `target`'s method `name` is called. */
function onCall(target: object, name: string, heard: () => void) {
  const methods = target as Record<string, ((...args: unknown[]) => unknown) | undefined>
  const method = methods[name]
  if (!method) throw new Error(`ghostty-web: no ${name} to listen to`)
  methods[name] = (...args) => {
    heard()
    return method.apply(target, args)
  }
}

type Listener = Parameters<EventTarget['addEventListener']>

/**
 * Runs `open`, noting the listeners it adds to `targets`; the returned function takes them all
 * off. Ghostty's dispose leaves some behind: its selection's mousedown on the document, and a
 * beforeinput on the host, whose closure holds the terminal. Through them the page would keep
 * every terminal ever made, canvas, Ghostty, and all its memory.
 */
function listenersAdded(targets: EventTarget[], open: () => void) {
  const added: [EventTarget, Listener][] = []
  const adds = targets.map((target) => target.addEventListener)
  targets.forEach((target, i) => {
    target.addEventListener = function (this: EventTarget, ...args: Listener) {
      added.push([target, args])
      adds[i].apply(this, args)
    }
  })
  try {
    open()
  } finally {
    targets.forEach((target, i) => {
      target.addEventListener = adds[i]
    })
  }
  return () => {
    for (const [target, [type, listener, options]] of added.splice(0)) {
      target.removeEventListener(type, listener, options)
    }
  }
}

/** Every line `term` keeps, scrollback first: what Find searches. */
export function terminalLines(term: Terminal) {
  return term.wasmTerm ? allLines(term.wasmTerm) : []
}

/**
 * Selects a match Find found in one of `terminalLines` and scrolls it into view, in the middle
 * when it was out of sight. Selected, ⌘C copies it. Set directly: Ghostty's own `select` counts
 * rows from elsewhere.
 */
export function showMatch(term: Terminal, line: TerminalLine, { col, length }: TextMatch) {
  const { selectionManager: selection } = term as unknown as { selectionManager?: Selection }
  if (!selection) return
  const { start, end } = cellsOf(line, col, length)
  const scrollback = term.getScrollbackLength()
  const top = scrollback - term.getViewportY()
  if (start.absoluteRow < top || end.absoluteRow >= top + term.rows) {
    const centered = scrollback - start.absoluteRow + Math.floor(term.rows / 2)
    term.scrollToLine(Math.max(0, Math.min(scrollback, centered)))
  }
  // The old match's rows are drawn again without it.
  selection.markCurrentSelectionDirty()
  selection.selectionStart = start
  selection.selectionEnd = end
  selection.requestRender()
}

/** The bottom screen of `term`'s lines, trimmed. */
function screenText(term: Terminal) {
  const buffer = term.buffer.active
  const lines: string[] = []
  for (let y = Math.max(0, buffer.length - term.rows); y < buffer.length; y++) {
    lines.push(buffer.getLine(y)?.translateToString(true) ?? '')
  }
  return lines.join('\n')
}
