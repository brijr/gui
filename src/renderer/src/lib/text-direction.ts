import type { Element, Nodes } from 'hast'
import { messageRefParts } from '../../../shared/image-refs'

export type Direction = 'ltr' | 'rtl'

/** A letter, or an invisible mark made to say which way to read. Digits and signs don't say. */
const LETTER = /[\p{L}\u061c\u200e\u200f]/u
/** Hebrew, Arabic and the other scripts written from right to left. */
const RIGHT_TO_LEFT =
  /[\u0590-\u08ff\u200f\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u

/**
 * Which way `text` reads: as its first letter does, which is also how Chromium decides it for a
 * line of its own (`own-direction` in styles.css). Null with no letter to go by.
 */
export function textDirection(text: string): Direction | null {
  const letter = LETTER.exec(text)?.[0]
  return letter ? (RIGHT_TO_LEFT.test(letter) ? 'rtl' : 'ltr') : null
}

/** `dir` for a paragraph with `code` in it, which doesn't count; none where it reads as ever. */
export const proseDir = (text: string) =>
  textDirection(text.replace(/`[^`\n]+`/g, '')) === 'rtl' ? 'rtl' : undefined

/** How a sent message reads, by its first letter: what it names (an image, a file) doesn't count. */
export function messageDirection(prompt: string): Direction {
  for (const part of messageRefParts(prompt)) {
    const direction = typeof part === 'string' ? textDirection(part) : null
    if (direction) return direction
  }
  return 'ltr'
}

/** The blocks of a reply that read in a direction of their own. Never code. */
const BLOCKS = new Set('p h1 h2 h3 h4 h5 h6 ul ol li blockquote table th td div'.split(' '))
const CODE = new Set(['code', 'pre'])

/**
 * Gives the blocks of a Markdown tree the direction of their first letter, code aside: a step in
 * Arabic that starts with `src/app.ts` is Arabic. Without a letter, a block reads as the one it's
 * in, and at the root as the one before it (`before`: what comes ahead of the tree). `dir` goes
 * only on a block that reads the other way from what it's in, so a reply with nothing written
 * from right to left stays as it was. Returns how the last block reads.
 */
export function setDirections(tree: Nodes, before: Direction): Direction {
  if (!('children' in tree)) return before
  const own = new Map<Nodes, Direction | null>()
  let mixed = before === 'rtl'
  const read = (node: Nodes): Direction | null => {
    // A backtick opens code that may still be streaming in.
    if (node.type === 'text' || node.type === 'raw')
      return textDirection(node.value.split('`', 1)[0])
    if (!('children' in node) || CODE.has(tag(node))) return null
    let first: Direction | null = null
    for (const child of node.children) {
      const direction = read(child)
      if (direction === 'rtl') mixed = true
      first ??= direction
    }
    own.set(node, first)
    return first
  }
  read(tree)
  if (!mixed) return 'ltr'
  const write = (node: Nodes, around: Direction, otherwise: Direction): Direction => {
    if (!('children' in node) || CODE.has(tag(node))) return otherwise
    if (node.type !== 'element' || !BLOCKS.has(node.tagName)) {
      for (const child of node.children) write(child, around, around)
      return otherwise
    }
    const direction = own.get(node) ?? otherwise
    if (direction !== around) node.properties.dir = direction
    // A right-to-left table's first column is on the right, so ":--" and "--:" swap sides too.
    if (around === 'rtl') mirror(node)
    for (const child of node.children) write(child, direction, direction)
    return direction
  }
  return tree.children.reduce<Direction>((last, child) => write(child, 'ltr', last), before)
}

const tag = (node: Nodes) => (node.type === 'element' ? node.tagName : '')

function mirror(cell: Element) {
  const { align } = cell.properties
  if (align === 'left') cell.properties.align = 'right'
  else if (align === 'right') cell.properties.align = 'left'
}
