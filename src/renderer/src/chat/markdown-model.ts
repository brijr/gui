import type { Root } from 'hast'

/** Bound both live parser input and per-frame mounting of a single dense root block. */
export const MAX_MARKDOWN_TAIL = 16_384
export const MARKDOWN_NODE_BUDGET = 400
/** A live tail over the node budget is shown as written, so it's parsed again only this often. */
export const DENSE_TAIL_MS = 180

export interface MarkdownBlock {
  key: string
  end: number
  tree: Root
  signature: string
  nodes: number
}

export interface MarkdownUpdate {
  reset: boolean
  complete: boolean
  /** Newly settled blocks while live; the full, reference-resolved document when complete. */
  blocks: MarkdownBlock[]
  tail: MarkdownBlock | null
  raw: string
  parsedSize: number
  /** `raw` wasn't parsed yet, only added to: ask again, even if no more text comes */
  again?: boolean
}
