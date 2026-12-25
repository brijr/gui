import { expect, test } from 'bun:test'
import type { Nodes } from 'hast'
import { renderToStaticMarkup } from 'react-dom/server'
import { markdownComponents } from '../src/renderer/src/chat/markdown'
import { completeMarkdown, StreamingMarkdown } from '../src/renderer/src/chat/markdown-parser'
import SmallMarkdown from '../src/renderer/src/chat/small-markdown'
import { hasLongWord, PIECE_CHARS, textPieces } from '../src/renderer/src/lib/long-text'

// Chromium lays out a long unbroken word, or a line that changes font at every word, in time and
// memory that grow with the square of its text node: a long line of Hindi froze the chat.

const HINDI = 'कृपया इस पेज को ठीक करें और बटन का रंग बदलें। '
const LONG = { hindi: HINDI.repeat(200), numbers: '0,'.repeat(5000), arabic: 'بسم'.repeat(3000) }
const cut = (text: string) => [textPieces(text)].flat()

/** The text nodes React makes of an element's children, one for each string. */
function drawnTexts(node: unknown, texts: string[] = []): string[] {
  if (typeof node === 'string') texts.push(node)
  else if (Array.isArray(node)) for (const child of node) drawnTexts(child, texts)
  else if (node && typeof node === 'object' && 'props' in node)
    drawnTexts((node.props as { children?: unknown }).children, texts)
  return texts
}
function treeTexts(node: Nodes, texts: string[] = []): string[] {
  if (node.type === 'text') texts.push(node.value)
  else if ('children' in node) for (const child of node.children) treeTexts(child, texts)
  return texts
}
const longest = (texts: string[]) => Math.max(...texts.map((text) => text.length))

test('long text is cut into short pieces that make up the same text', () => {
  for (const text of [
    ...Object.values(LONG),
    `a${'🚀修'.repeat(5000)}`,
    `${'  one\r\n\n\ttwo  \n'.repeat(500)}\n`,
    ' '.repeat(3000),
    `${'x'.repeat(PIECE_CHARS)}${'🚀'.repeat(PIECE_CHARS)}`,
  ]) {
    const pieces = cut(text)
    expect(pieces.join('')).toBe(text)
    expect(longest(pieces)).toBeLessThanOrEqual(PIECE_CHARS)
    expect(pieces.every((piece) => piece !== '' && !/[\uD800-\uDBFF]$/.test(piece))).toBe(true)
  }
  expect(cut(LONG.hindi).every((piece) => piece.endsWith(' '))).toBe(true)
})

test('ordinary text stays one piece, and text that grows keeps the pieces it has', () => {
  for (const text of ['', 'Fix the button', 'x'.repeat(PIECE_CHARS)])
    expect(textPieces(text)).toBe(text)
  let before: string[] = []
  for (let end = 1; end < 3000; end += 7) {
    const pieces = cut(LONG.hindi.slice(0, end))
    expect(pieces.slice(0, before.length - 1)).toEqual(before.slice(0, -1))
    before = pieces
  }
})

test('a reply draws no long text node, wherever its Markdown puts the text', () => {
  const places = (text: string) => [
    text,
    `- ${text}`,
    `|a|b|\n|-|-|\n|x|${text}|`,
    `## ${text}`,
    `so \`${text}\``,
    `\`\`\`\n${text}\n\`\`\``,
    `so **${text.trim()}** and *more*`,
    `> [${text}](https://example.com)`,
  ]
  for (const long of Object.values(LONG))
    for (const text of places(long)) {
      const all = (texts: string[]) => texts.join('').replace(/\s/g, '')
      const finished = completeMarkdown(text).flatMap((block) => treeTexts(block.tree))
      expect(all(finished)).toContain(long.replace(/\s/g, ''))
      expect(longest(finished)).toBeLessThanOrEqual(PIECE_CHARS)

      const { tail } = new StreamingMarkdown().update(text, true)
      if (!tail) throw new Error('Expected an unfinished block')
      expect(longest(treeTexts(tail.tree))).toBeLessThanOrEqual(PIECE_CHARS)

      let small: string[] = []
      const Probe = ({ children }: { children?: unknown }) => {
        small = drawnTexts(children)
        return null
      }
      const tags = ['p', 'ul', 'table', 'h2', 'pre', 'blockquote'] as const
      const components = Object.fromEntries(tags.map((tag) => [tag, Probe]))
      renderToStaticMarkup(<SmallMarkdown text={text} components={components} />)
      expect(all(small)).toBe(all(finished))
      expect(longest(small)).toBeLessThanOrEqual(PIECE_CHARS)
      expect(
        renderToStaticMarkup(<SmallMarkdown text={text} components={markdownComponents} />),
      ).toContain(long.slice(0, 400))
    }
})

test('only a word without a break counts as long', () => {
  expect(hasLongWord('')).toBe(false)
  expect(hasLongWord('word '.repeat(10_000))).toBe(false)
  expect(hasLongWord(`${'x'.repeat(1900)}\n`.repeat(50))).toBe(false)
  expect(hasLongWord(`${'x'.repeat(1900)}\t`.repeat(50))).toBe(false)
  expect(hasLongWord('0,'.repeat(1001))).toBe(true)
  expect(hasLongWord(`Look at ${'0,'.repeat(1001)} please`)).toBe(true)
})

test('the check for a long word stops at the first one, and reads other text once', () => {
  const counted = (text: string) => {
    let reads = 0
    hasLongWord({
      length: text.length,
      charCodeAt: (at: number) => {
        reads++
        return text.charCodeAt(at)
      },
    } as string)
    return reads
  }
  expect(counted('0,'.repeat(500_000))).toBeLessThan(3000)
  expect(counted('word '.repeat(20_000))).toBeLessThanOrEqual(100_001)
})
