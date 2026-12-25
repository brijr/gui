import type { Nodes, Root } from 'mdast'

/** Empty cells one message may add to rows shorter than their table's header. */
export const MAX_ADDED_CELLS = 5000

/**
 * Each short row is filled up to the header's width when it's drawn, so a few thousand characters
 * (hundreds of columns, hundreds of short rows) can ask for a million cells. A table that would
 * take the message past the limit is shown as it was written instead. Returns the cells added so
 * far, for a message that is drawn in parts.
 */
export function boundTables(parent: Nodes, source: string, added = 0): number {
  if (!('children' in parent)) return added
  for (const [index, node] of parent.children.entries()) {
    if (node.type !== 'table') {
      added = boundTables(node, source, added)
      continue
    }
    const width = node.children[0].children.length
    let short = 0
    // Not the last row: while a reply streams its cells are still arriving, and a table shouldn't
    // turn to text and back.
    for (const row of node.children.slice(0, -1)) short += Math.max(0, width - row.children.length)
    if (added + short <= MAX_ADDED_CELLS) {
      added += short
      continue
    }
    const value = source.slice(node.position?.start.offset, node.position?.end.offset)
    const children: Nodes[] = parent.children
    children[index] = {
      type: 'paragraph',
      children: [],
      position: node.position,
      data: {
        // A <p> would lose its element, and its line breaks, in a list without blank lines.
        hName: 'div',
        hProperties: { className: ['whitespace-pre-wrap'] },
        hChildren: [{ type: 'text', value }],
      },
    }
  }
  return added
}

/** The same limit for ReactMarkdown. */
export function remarkBoundTables() {
  return (tree: Root, file: { value: unknown }) => {
    boundTables(tree, String(file.value))
  }
}
