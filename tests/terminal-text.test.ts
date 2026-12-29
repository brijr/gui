import { describe, expect, test } from 'bun:test'
import { Ghostty, LinkDetector, SelectionManager } from 'ghostty-web'
import { WASM } from '../scripts/build-ghostty'
import {
  allLines,
  type Cell,
  cellsOf,
  mendGhosttyText,
  type Selection,
} from '../src/renderer/src/app/terminal-text'
import { findInLines } from '../src/shared/find'

// What Copy, Select All, Find, a double click and ⌘-click get out of a drawer terminal: the real
// engine, and Ghostty's own selection and links as Gui mends them.
mendGhosttyText()

const config = { scrollbackLimit: 16 * 1024 * 1024, fgColor: 0, bgColor: 0, cursorColor: 0 }

/** A terminal that printed `output`; `scrolled` is how many rows it's scrolled up. */
async function printed(output: string, cols = 40, rows = 8) {
  const wasmTerm = (await Ghostty.load(WASM)).createTerminal(cols, rows, config)
  wasmTerm.write(output)
  const view = { wasmTerm, viewportY: 0 }
  const clipboard: string[] = []
  const selection: Selection & {
    selectAll(): void
    getWordAtCell(col: number, row: number): unknown
  } = Object.assign(Object.create(SelectionManager.prototype), {
    terminal: view,
    wasmTerm,
    selectionStart: null,
    selectionEnd: null,
    selectionChangedEmitter: { fire() {} },
    copyToClipboard: async (text: string) => void clipboard.push(text),
  })
  const links = new LinkDetector(view as unknown as ConstructorParameters<typeof LinkDetector>[0])
  /** Selected from one [row, col] to another, as a drag does. */
  const copy = (from: [number, number], to: [number, number]) => {
    const cell = ([absoluteRow, col]: [number, number]): Cell => ({ col, absoluteRow })
    selection.selectionStart = cell(from)
    selection.selectionEnd = cell(to)
    return selection.getSelection()
  }
  return {
    wasmTerm,
    view,
    clipboard,
    selection,
    copy,
    /** Its rows on the screen, whole. */
    copyRows: (from: number, to = from) => copy([from, 0], [to, cols - 1]),
    doubleClick(col: number, row: number) {
      selection.selectionStart = null
      selection.selectionEnd = null
      // Whatever it gives, Ghostty selects in the row clicked.
      expect(selection.getWordAtCell(col, row)).toBeNull()
      return selection.getSelection()
    },
    linkAt: async (col: number, row: number) => (await links.getLinkAt(col, row))?.text,
    link: (col: number, row: number) => links.getLinkAt(col, row),
    /** What Find selects for each match. */
    found(query: string) {
      const lines = allLines(wasmTerm)
      const texts = lines.map(({ text }) => text)
      return findInLines(texts, query).map(({ row, col, length }) => {
        const { start, end } = cellsOf(lines[row], col, length)
        return copy([start.absoluteRow, start.col], [end.absoluteRow, end.col])
      })
    },
  }
}
const long = `https://github.com/login/oauth/authorize?client_id=178c6f&state=${'0123456789'.repeat(5)}`

describe('Copy gives the text a program printed', () => {
  for (const text of [
    'エラー: 日本語のファイル.txt',
    '✅ Done in 2s',
    '한국어.txt',
    '한국어.txt'.normalize('NFD'),
    'café café'.normalize('NFD'),
    '👨‍👩‍👧 family 🚀 ❤️',
    'हिन्दी.txt مرحبا',
    '┌──┐ ▀▄ █',
    'a  b   c',
  ]) {
    test(text, async () => {
      expect((await printed(`${text}\r\n$ `, 60)).copyRows(0)).toBe(text)
    })
  }

  test('one line, though the terminal wrapped it', async () => {
    const { copy, copyRows } = await printed(`${long}\r\nnext`)
    expect(copyRows(0, 3)).toBe(`${long}\nnext`)
    // Part of it, forwards and backwards.
    expect(copy([0, 8], [1, 3])).toBe(long.slice(8, 44))
    expect(copy([1, 3], [0, 8])).toBe(long.slice(8, 44))
  })

  test('a wide letter that didn’t fit at the end of a row leaves no gap', async () => {
    const text = `x${'日本語'.repeat(10)}`
    const { copyRows, found } = await printed(text, 40)
    expect(copyRows(0, 1)).toBe(text)
    expect(found('日本語')).toHaveLength(10)
    expect(new Set(found('日本語'))).toEqual(new Set(['日本語']))
  })

  test('lines that end at the last column stay apart', async () => {
    const row = 'x'.repeat(40)
    const { copyRows } = await printed(`${row}\r\n${row}\r\nend`)
    expect(copyRows(0, 2)).toBe(`${row}\n${row}\nend`)
  })

  test('spaces where a line wraps stay, those after its end go', async () => {
    const text = `${'x'.repeat(39)}  two`
    expect((await printed(`${text}   \r\nnext`)).copyRows(0, 2)).toBe(`${text}\nnext`)
  })

  test('from or to half a wide letter, all of it', async () => {
    const { copy } = await printed('日本語')
    expect(copy([0, 1], [0, 3])).toBe('日本')
    expect(copy([0, 3], [0, 4])).toBe('本語')
    expect(copy([0, 4], [0, 3])).toBe('本語')
  })

  test('blank lines stay, and cells a program jumped over are spaces', async () => {
    const { copyRows, found } = await printed('one\r\n\r\na\x1b[20Gerror')
    expect(copyRows(0, 2)).toBe(`one\n\na${' '.repeat(18)}error`)
    expect(found('error')).toEqual(['error'])
  })

  test('a full-screen program’s rows are its own, but for a line it let wrap', async () => {
    const { copyRows, found, linkAt } = await printed(
      `${'before\r\n'.repeat(30)}\x1b[?1049h\x1b[H${'a'.repeat(40)}\x1b[2;1H${'b'.repeat(40)}\x1b[3;1H${long}`,
    )
    expect(copyRows(0, 4)).toBe(`${'a'.repeat(40)}\n${'b'.repeat(40)}\n${long}`)
    expect(found('before')).toEqual([])
    expect(await linkAt(3, 3)).toBe(long)
  })

  test('after a new size, from what was selected before too', async () => {
    const { wasmTerm, copy, copyRows } = await printed(`${long}\r\nnext`)
    wasmTerm.resize(200, 8)
    expect(copyRows(0, 1)).toBe(`${long}\nnext`)
    expect(copy([0, 0], [0, 199])).toBe(long)
    wasmTerm.resize(20, 4)
    // Past its last column, and its last row.
    expect(copy([0, 150], [0, 199])).toBe('')
    expect(copy([500, 0], [510, 5])).toBe('')
  })
})

describe('a line scrolled off the screen is one line too', () => {
  const full = 'x'.repeat(40)
  const accents = 'cafe\u0301 한국어'.normalize('NFD')
  const lines = [long, full, `${full} and on`, '日本語'.repeat(9), accents, '', 'error']
  const after = [...Array.from({ length: 30 }, (_, i) => `${i}`), accents]
  const all = [...lines, ...after]

  test('to Copy, Find, a double click and ⌘-click', async () => {
    const terminal = await printed(all.join('\r\n'))
    const { copy, copyRows, found, linkAt, doubleClick, view, wasmTerm } = terminal
    const above = wasmTerm.getScrollbackLength()
    expect(copyRows(0, above + 7)).toBe(all.join('\n'))
    expect(copy([0, 8], [1, 3])).toBe(long.slice(8, 44))
    expect(await linkAt(3, 0)).toBe(long)
    expect(await linkAt(3, 2)).toBe(long)
    expect(found('0123456789'.repeat(5))).toEqual(['0123456789'.repeat(5)])
    view.viewportY = above
    expect(doubleClick(0, 3)).toBe(full)
    expect(doubleClick(39, 4)).toBe(full)
    expect(doubleClick(1, 5)).toBe('and')
  })

  test('at another width, and with its first rows let go', async () => {
    const { wasmTerm, copyRows, linkAt } = await printed(all.join('\r\n'))
    for (const cols of [23, 90, 40]) {
      wasmTerm.resize(cols, 8)
      const { text } = allLines(wasmTerm)[0]
      expect(text).toBe(long)
      expect(allLines(wasmTerm).map((line) => line.text)).toEqual(all)
    }
    // Clearing what's scrolled off keeps the screen.
    wasmTerm.write(`\r\n${'y'.repeat(400)}\x1b[3J`)
    expect(wasmTerm.getScrollbackLength()).toBe(0)
    expect(copyRows(0, 7)).toBe('y'.repeat(320))
    expect(await linkAt(0, 0)).toBeUndefined()
  })
})

test('Select All takes everything, the lines scrolled away too', async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `${i + 1}`)
  const { selection, view } = await printed(lines.join('\r\n'))
  for (const scrolled of [0, 30]) {
    view.viewportY = scrolled
    selection.selectAll()
    expect(selection.getSelection()).toBe(lines.join('\n'))
  }
})

test('Find marks the text it found', async () => {
  const { found } = await printed(
    `日本語のエラー error is here\r\n✅✅ Error\r\n${'x'.repeat(38)}error\r\n${'cafe\u0301 '.repeat(3)}error`,
  )
  expect(found('error')).toEqual(['error', 'Error', 'error', 'error'])
  expect(found('エラー')).toEqual(['エラー'])
  expect(found('cafe\u0301')).toHaveLength(3)
})

test('a match covers both halves of a wide letter, and an accent’s letter once', async () => {
  const { wasmTerm } = await printed('日本 cafe\u0301')
  const [line] = allLines(wasmTerm)
  expect(cellsOf(line, 0, 2)).toEqual({
    start: { col: 0, absoluteRow: 0 },
    end: { col: 3, absoluteRow: 0 },
  })
  expect(cellsOf(line, 3, 4).end.col).toBe(8)
  // One that ends its line, too.
  const [wide] = allLines((await printed('エラー')).wasmTerm)
  expect(cellsOf(wide, 0, 3).end.col).toBe(5)
})

describe('a double click selects the word under it', () => {
  test('in any script, and copies it', async () => {
    const { doubleClick, clipboard } = await printed(
      'a-long-word_1 日本語, Köln! cafe\u0301s می\u200cخواهم',
      60,
    )
    expect(doubleClick(5, 0)).toBe('a-long-word_1')
    // Either half of a letter.
    for (const col of [14, 17, 19]) expect(doubleClick(col, 0)).toBe('日本語')
    expect(doubleClick(22, 0)).toBe('Köln')
    expect(doubleClick(28, 0)).toBe('cafe\u0301s')
    expect(doubleClick(36, 0)).toBe('می\u200cخواهم')
    expect(clipboard.slice(0, 2)).toEqual(['a-long-word_1', '日本語'])
    // Between words, nothing.
    const copied = clipboard.length
    for (const col of [13, 20, 26, 59]) expect(doubleClick(col, 0)).toBe('')
    expect(clipboard).toHaveLength(copied)
  })

  test('the one in sight, when scrolled up', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => (i < 40 ? `word-${i} b` : 'x'))
    const { doubleClick, view } = await printed(lines.join('\r\n'))
    view.viewportY = 30
    // 52 rows are above the screen, so 22 is at its top.
    expect(doubleClick(3, 0)).toBe('word-22')
    expect(doubleClick(3, 7)).toBe('word-29')
  })

  test('whole, though it wrapped', async () => {
    const word = 'w'.repeat(50)
    const { doubleClick } = await printed(`see ${word} there`)
    expect(doubleClick(20, 0)).toBe(word)
    expect(doubleClick(3, 1)).toBe(word)
  })
})

describe('⌘-click finds the address under it', () => {
  test('whole, on each row it takes', async () => {
    const { linkAt, link, wasmTerm } = await printed(`Open ${long} now`)
    for (const [col, row] of [
      [5, 0],
      [39, 0],
      [0, 1],
      [39, 1],
      [0, 2],
    ])
      expect(await linkAt(col, row)).toBe(long)
    expect(await linkAt(4, 0)).toBeUndefined()
    expect((await link(5, 0))?.range).toEqual({
      start: { x: 5, y: 0 },
      end: { x: (5 + long.length - 1) % 40, y: Math.floor((5 + long.length - 1) / 40) },
    })
    // The same as long as nothing's printed: Ghostty draws its line anew for another.
    expect(await link(5, 0)).toBe(await link(0, 2))
    // Beside the rows, in the margin, there's none.
    for (const col of [-1, 40]) expect(await linkAt(col, 1)).toBeUndefined()
    // At another width it takes other rows.
    wasmTerm.resize(60, 8)
    expect((await link(5, 0))?.range.end).toEqual({ x: (5 + long.length - 1) % 60, y: 1 })
  })

  test('without what follows it, or the start of the next line', async () => {
    const full = 'http://localhost:3000/'.padEnd(40, 'x')
    const { linkAt } = await printed(
      [
        '(http://a.b/c), http://d.e/f. see',
        full,
        'http://localhost:4000/',
        '日本 http://a.b/c?d=e,',
        'https:// and tel:12',
      ].join('\r\n'),
    )
    expect(await linkAt(3, 0)).toBe('http://a.b/c')
    expect(await linkAt(13, 0)).toBeUndefined()
    expect(await linkAt(20, 0)).toBe('http://d.e/f')
    expect(await linkAt(28, 0)).toBeUndefined()
    expect(await linkAt(39, 1)).toBe(full)
    expect(await linkAt(0, 2)).toBe('http://localhost:4000/')
    // Two wide letters and a space come before it: its first cell is the sixth.
    expect(await linkAt(4, 3)).toBeUndefined()
    expect(await linkAt(5, 3)).toBe('http://a.b/c?d=e')
    expect(await linkAt(20, 3)).toBe('http://a.b/c?d=e')
    expect(await linkAt(21, 3)).toBeUndefined()
    expect(await linkAt(2, 4)).toBeUndefined()
    expect(await linkAt(15, 4)).toBeUndefined()
  })

  test('each its own, among links a program named', async () => {
    const named = (url: string) => `\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`
    const { linkAt } = await printed(`${named('http://a.b/1')}\r\n${named('http://a.b/2')}`)
    expect(await linkAt(2, 0)).toBe('http://a.b/1')
    expect(await linkAt(2, 1)).toBe('http://a.b/2')
  })

  test('opens with ⌘ or Ctrl held, and not without', async () => {
    const { link } = await printed('http://localhost:3000/')
    const opened: unknown[] = []
    const had = Object.getOwnPropertyDescriptor(globalThis, 'window')
    Object.assign(globalThis, { window: { open: (url: string) => opened.push(url) } })
    try {
      const found = await link(3, 0)
      for (const held of [{}, { metaKey: true }, { ctrlKey: true }]) {
        found?.activate(held as unknown as MouseEvent)
      }
    } finally {
      if (had) Object.defineProperty(globalThis, 'window', had)
      else delete (globalThis as { window?: unknown }).window
    }
    expect(opened).toEqual(['http://localhost:3000/', 'http://localhost:3000/'])
  })
})
