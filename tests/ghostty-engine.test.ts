import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Ghostty, type GhosttyCell, type GhosttyTerminal } from 'ghostty-web'
import { GHOSTTY_WEB, sha256, WASM, WASM_SHA256 } from '../scripts/build-ghostty'

// The drawer terminals' engine, which Gui builds itself (scripts/build-ghostty.ts).

test('the engine is the one the script builds, for the ghostty-web that is installed', () => {
  expect(sha256(readFileSync(WASM))).toBe(WASM_SHA256)
  // Another version needs its engine built again, or the package's own if it no longer hangs.
  const installed = join(import.meta.dirname, '../node_modules/ghostty-web/package.json')
  const { version } = JSON.parse(readFileSync(installed, 'utf8'))
  expect(version).toBe(GHOSTTY_WEB)
})

const config = { scrollbackLimit: 16 * 1024 * 1024, fgColor: 0, bgColor: 0, cursorColor: 0 }
async function terminalWith(lines: string[], cols = 80) {
  const terminal = (await Ghostty.load(WASM)).createTerminal(cols, 24, config)
  terminal.write(lines.join(''))
  return terminal
}

/** Every letter it holds, accents too, whatever the width it wraps at. */
function letters(terminal: GhosttyTerminal) {
  terminal.update()
  let text = ''
  const add = (cells: GhosttyCell[] | null, accented: (col: number) => string) =>
    cells?.forEach((cell, col) => {
      if (cell.width === 0 || cell.codepoint <= 32) return
      text += cell.grapheme_len ? accented(col) : String.fromCodePoint(cell.codepoint)
    })
  const above = terminal.getScrollbackLength()
  for (let row = 0; row < above; row++) {
    add(terminal.getScrollbackLine(row), (col) => terminal.getScrollbackGraphemeString(row, col))
  }
  for (let row = 0; row < terminal.rows; row++) {
    add(terminal.getLine(row), (col) => terminal.getGraphemeString(row, col))
  }
  return text
}

/**
 * What Ghostty wraps wrong as published: at these widths it prints lines twice or stops. At
 * others it never returns, which a test can't report.
 */
const LINES: Record<string, [count: number, line: (i: number) => string]> = {
  'words with a link behind them': [
    300,
    (i) => `see \x1b]8;;http://a.b/\x1b\\page ${i}\x1b]8;;\x1b\\ here\r\n`,
  ],
  'accents apart from their letter': [
    1000,
    (i) => `${`./문서/한국어 파일 ${i}.txt`.normalize('NFD')}\r\n`,
  ],
  'a color for each letter': [
    300,
    (i) =>
      `${[...`line ${i} of many colors`]
        .map((letter, col) => `\x1b[38;2;${(i * 7) & 255};${(col * 11) & 255};9m${letter}`)
        .join('')}\x1b[0m\r\n`,
  ],
}

describe('a terminal dragged narrower and wider keeps its text', () => {
  for (const [what, [count, line]] of Object.entries(LINES)) {
    test(what, async () => {
      const terminal = await terminalWith(Array.from({ length: count }, (_, i) => line(i)))
      const before = letters(terminal)
      expect(before.length).toBeGreaterThan(count * 10)
      for (const cols of [60, 80]) terminal.resize(cols, 24)
      expect(letters(terminal) === before).toBe(true)
      terminal.write('and it goes on\r\n')
      expect(letters(terminal).endsWith('anditgoeson')).toBe(true)
    })
  }
})

test('it says of every row whether it goes on from the one above, scrolled off the screen or not', async () => {
  const terminal = await terminalWith([`${'x'.repeat(25)}\r\n${'y'.repeat(10)}\r\n`], 10)
  terminal.write('\n'.repeat(22))
  const above = terminal.getScrollbackLength()
  expect(above).toBe(3)
  const goesOn = [-4, -3, -2, -1, 0, 1, 23, 24].map((row) => terminal.isRowWrapped(row))
  expect(goesOn).toEqual([false, false, true, true, false, false, false, false])
})

test('a resize it can’t do throws, in place of dropping lines and carrying on', async () => {
  const link = (i: number) =>
    `see \x1b]8;id=${i};http://a.b/${i}\x1b\\page ${i}\x1b]8;;\x1b\\ here\r\n`
  const terminal = await terminalWith(Array.from({ length: 1000 }, (_, i) => link(i)))
  expect(() => terminal.resize(60, 24)).toThrow(WebAssembly.RuntimeError)
})

/** Each stopped the engine for good when it was only built safe: see CHANGES in the script. */
const SKIPPED: Record<string, string> = {
  'a tab code without its number': '\x1b[?W',
  'a tab code with a number too large': '\x1b[999g',
  'no blanks to insert': '\x1b[0@',
  'an underline without its kind': '\x1b[4:m',
  'a device code with 26 numbers': `\x1bP${'1;'.repeat(25)}1q\x1b\\`,
  'a switch to 132 columns': '\x1b[?40h\x1b[?3h',
}
for (const [what, code] of Object.entries(SKIPPED)) {
  test(`${what} is skipped, and what comes after it is drawn`, async () => {
    expect(letters(await terminalWith(['before', code, 'after']))).toBe('beforeafter')
  })
}

test('letters inserted between margins after wide ones are drawn', async () => {
  const text = '\x1b[4h한국\x1b[?69h\x1b[2;3s\x1b[1;2H한국\x1b[1;2Ha'
  expect(letters(await terminalWith([text], 3))).toBe('a국')
})

test('an emoji that takes a second cell is whole wherever it lands', async () => {
  // In a link, making room for it can move the page it's on.
  for (let before = 50; before < 79; before++) {
    const text = 'x'.repeat(before)
    const terminal = await terminalWith([`\x1b]8;;http://a.b/\x1b\\${text}❤️`])
    expect(letters(terminal)).toBe(`${text}❤️`)
  }
})

test('a letter with hundreds of marks is drawn', async () => {
  const terminal = await terminalWith([`e${'\u0301'.repeat(1000)}x`])
  expect(letters(terminal)).toMatch(/^e\u0301+x$/)
})
