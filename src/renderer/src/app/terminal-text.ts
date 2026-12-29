import { type GhosttyTerminal, type ILink, LinkDetector, SelectionManager } from 'ghostty-web'

/** A cell of a terminal: its row counts from the oldest line kept, scrollback first. */
export interface Cell {
  col: number
  absoluteRow: number
}

/** A line as it was printed, on however many rows it takes. */
export interface TerminalLine {
  text: string
  /** The cell each of the text's letters is in, counted from the first of all cells kept. */
  cells: number[]
  /** The cell after its last letter's. */
  end: number
  /** The cells in a row, which `cells` is counted with. */
  cols: number
}

/**
 * The lines between two cells: what Copy, Find, links and a double click all read. A wide
 * letter's second cell isn't a letter, and a row that was only wrapped goes on the line above.
 */
export function readLines(term: GhosttyTerminal, from: Cell, to: Cell) {
  term.update()
  const { cols, rows } = term
  const above = term.getScrollbackLength()
  const screen = term.getViewport()
  const lines: TerminalLine[] = []
  for (let row = from.absoluteRow; row <= Math.min(to.absoluteRow, above + rows - 1); row++) {
    const scrolledOff = row < above
    const cells = scrolledOff ? term.getScrollbackLine(row) : screen
    if (!cells) continue
    const first = scrolledOff ? 0 : (row - above) * cols
    let line = lines.at(-1)
    if (!line || !goesOn(term, row, above)) {
      line = { text: '', cells: [], end: 0, cols }
      lines.push(line)
    }
    let col = row === from.absoluteRow ? from.col : 0
    // From the second half of a wide letter: all of it.
    if (col > 0 && cells[first + col - 1]?.width === 2) col--
    let last = Math.min(row === to.absoluteRow ? to.col : cols - 1, cols - 1)
    // Never written, after its last letter: most of a row, usually.
    while (last >= col && !cells[first + last].codepoint && cells[first + last].width) last--
    line.end = row * cols + last + 1
    for (; col <= last; col++) {
      const { codepoint, width, grapheme_len } = cells[first + col]
      if (width === 0) continue
      let letter = codepoint ? String.fromCodePoint(codepoint) : ' '
      if (grapheme_len) {
        letter = scrolledOff
          ? term.getScrollbackGraphemeString(row, col)
          : term.getGraphemeString(row - above, col)
      }
      line.text += letter
      for (let i = 0; i < letter.length; i++) line.cells.push(row * cols + col)
    }
  }
  for (const line of lines) line.text = line.text.trimEnd()
  return lines
}

/** Whether a row was only wrapped off the one above it. Ghostty says so of those on the screen. */
function goesOn(term: GhosttyTerminal, row: number, above = term.getScrollbackLength()) {
  return row >= above && term.isRowWrapped(row - above)
}

/** Every line `term` keeps, scrollback first. */
export function allLines(term: GhosttyTerminal) {
  return readLines(term, { col: 0, absoluteRow: 0 }, lastCell(term))
}

const lastCell = (term: GhosttyTerminal): Cell => ({
  col: term.cols - 1,
  absoluteRow: term.getScrollbackLength() + term.rows - 1,
})

/** The first and last cell of part of a line's text, both halves of a wide letter. */
export function cellsOf(line: TerminalLine, start: number, length: number) {
  const { cells, cols } = line
  let end = start + length - 1
  while (cells[end + 1] === cells[end]) end++
  const cell = (at: number): Cell => ({ col: at % cols, absoluteRow: Math.floor(at / cols) })
  const next = cells[end + 1] ?? line.end
  return { start: cell(cells[start]), end: cell(next - 1) }
}

/** The rows of a line looked at each way from the pointer: a line can be a whole file. */
const REACH = 100

/** What `pattern` matches at a cell, in the whole line that cell is in. */
function matchAt(term: GhosttyTerminal, { col, absoluteRow }: Cell, pattern: RegExp) {
  let from = absoluteRow
  let to = absoluteRow
  while (absoluteRow - from < REACH && goesOn(term, from)) from--
  while (to - absoluteRow < REACH && goesOn(term, to + 1)) to++
  const { cols } = term
  const [line] = readLines(term, { col: 0, absoluteRow: from }, { col: cols - 1, absoluteRow: to })
  const here = absoluteRow * cols + col
  if (!line || here >= line.end) return null
  const at = line.cells.findLastIndex((cell) => cell <= here)
  for (const { 0: text, index } of line.text.matchAll(pattern)) {
    if (at >= index && at < index + text.length)
      return { text, ...cellsOf(line, index, text.length) }
  }
  return null
}

/** Letters and digits of any script, _ and -. Joiners are in words too, as in Persian ones. */
const WORD = /[\p{L}\p{N}_-](?:[\p{L}\p{M}\p{N}_-]|\u200c|\u200d)*/gu
/** An address, as ghostty-web has it: without the punctuation that follows one. */
const ADDRESS =
  /(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git:\/\/|tel:|magnet:|gemini:\/\/|gopher:\/\/|news:)[\w\-.~:/?#@!$&*+,;=%]*[\w\-~:/#@$&*+=%]/gi

/** The parts of Ghostty's selection used here, private in its types. */
export interface Selection {
  wasmTerm: GhosttyTerminal
  selectionStart: Cell | null
  selectionEnd: Cell | null
  selectionChangedEmitter: { fire(): void }
  viewportRowToAbsolute(row: number): number
  getSelection(): string
  copyToClipboard(text: string): Promise<void>
  markCurrentSelectionDirty(): void
  requestRender(): void
}

/** The parts of what finds Ghostty's links used here, private in its types. */
interface Links {
  terminal: { wasmTerm?: GhosttyTerminal }
  /** Emptied as output comes. */
  linkCache: Map<string, ILink>
}

/**
 * Ghostty's own, which get a terminal's text wrong, in place of which these go. They read a row
 * at a time, so an address or a command longer than the terminal is wide came in pieces; took
 * the second half of a wide letter for a space; and read the screen's rows, whatever was
 * scrolled to.
 */
const selection: Partial<Selection> & ThisType<Selection> & Record<string, unknown> = {
  getSelection() {
    const { selectionStart: a, selectionEnd: b } = this
    if (!a || !b) return ''
    const forward =
      a.absoluteRow < b.absoluteRow || (a.absoluteRow === b.absoluteRow && a.col <= b.col)
    const lines = forward ? readLines(this.wasmTerm, a, b) : readLines(this.wasmTerm, b, a)
    return lines.map(({ text }) => text).join('\n')
  },
  /** All of it, scrollback too, where Ghostty's took a screenful. */
  selectAll() {
    this.selectionStart = { col: 0, absoluteRow: 0 }
    this.selectionEnd = lastCell(this.wasmTerm)
    this.requestRender()
    this.selectionChangedEmitter.fire()
  },
  /** Only a double click asks. It would select in one row, so this selects, and gives it none. */
  getWordAtCell(col: number, row: number) {
    const cell = { col, absoluteRow: this.viewportRowToAbsolute(row) }
    const word = matchAt(this.wasmTerm, cell, WORD)
    if (!word) return null
    this.selectionStart = word.start
    this.selectionEnd = word.end
    this.requestRender()
    void this.copyToClipboard(this.getSelection())
    this.selectionChangedEmitter.fire()
    return null
  },
}

/** The address at a cell. Ghostty's kept one for all of the links a program names itself. */
async function getLinkAt(this: Links, col: number, absoluteRow: number) {
  const { wasmTerm } = this.terminal
  // Beside the rows, in the terminal's margin.
  if (!wasmTerm || col < 0 || col >= wasmTerm.cols) return
  const link = matchAt(wasmTerm, { col, absoluteRow }, ADDRESS)
  // No more than its start, "https://".
  if (!link || link.text.length <= 8) return
  const { text, start, end } = link
  // The same one while the pointer moves over it.
  const key = [text, start.absoluteRow, start.col, end.absoluteRow, end.col].join(' ')
  const known = this.linkCache.get(key)
  if (known) return known
  const found: ILink = {
    text,
    range: {
      start: { x: start.col, y: start.absoluteRow },
      end: { x: end.col, y: end.absoluteRow },
    },
    activate: ({ ctrlKey, metaKey }) => {
      if (ctrlKey || metaKey) window.open(text, '_blank', 'noopener,noreferrer')
    },
  }
  this.linkCache.set(key, found)
  return found
}

/** Every Ghostty terminal reads its text as above: on the classes, as `guardGhosttyWrites`. */
export function mendGhosttyText() {
  Object.assign(SelectionManager.prototype, selection)
  Object.assign(LinkDetector.prototype, { getLinkAt })
}
