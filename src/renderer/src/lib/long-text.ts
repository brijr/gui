import type { Parents, RootContent } from 'hast'

/** Characters Chromium lays out as one piece. */
export const PIECE_CHARS = 500
/** Past this many characters without a space, a word is long enough to stall the message box. */
const LONG_WORD_CHARS = 2000

/**
 * `text` as neighbouring text nodes of at most PIECE_CHARS characters, cut after a space where
 * there is one. They read, wrap, look, copy and search as the one text would.
 *
 * As a single node, Chromium shapes the rest of an unbroken word again for each line it's broken
 * into, where the font joins or kerns every pair ("0,0,0,…", Arabic), and keeps a copy of the
 * line's runs for each line of it where the font changes at every word (Hindi, emoji between
 * words). Both grow with the square of the node: 80,000 characters of Hindi took 1.1 GB, and
 * the chat froze as the message arrived and again each time it was opened.
 */
export function textPieces(text: string): string | string[] {
  if (text.length <= PIECE_CHARS) return text
  const pieces: string[] = []
  let at = 0
  while (text.length - at > PIECE_CHARS) {
    let piece = text.slice(at, at + PIECE_CHARS)
    const space = piece.lastIndexOf(' ')
    if (space !== -1) piece = piece.slice(0, space + 1)
    // Never between the halves of one character.
    else if (/[\uD800-\uDBFF]$/.test(piece)) piece = piece.slice(0, -1)
    pieces.push(piece)
    at += piece.length
  }
  pieces.push(text.slice(at))
  return pieces
}

/** The same for the texts right inside one element of a Markdown tree. */
export function cutTexts(node: Parents) {
  if (!node.children.some((child) => child.type === 'text' && child.value.length > PIECE_CHARS))
    return
  const children: RootContent[] = []
  for (const child of node.children) {
    if (child.type !== 'text') children.push(child)
    else
      for (const value of [textPieces(child.value)].flat()) children.push({ type: 'text', value })
  }
  node.children = children as typeof node.children
}

/** Whether a word is so long that the message box, whose text is one node, goes without kerning. */
export function hasLongWord(text: string) {
  let start = 0
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code === 32 || code === 10 || code === 9) start = at + 1
    else if (at - start >= LONG_WORD_CHARS) return true
  }
  return false
}
