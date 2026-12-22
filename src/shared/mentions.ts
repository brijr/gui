/**
 * Pure helpers for `@` attachment mentions in the composer: detecting an active `@query`
 * token at the caret and filtering the current draft's attachments.
 */

export interface MentionQuery {
  query: string
  start: number
  end: number
}

/**
 * The `@query` the caret is at the end of: `@` starts the message or follows whitespace,
 * and `query` runs to the caret with no whitespace or `@` (so emails like `a@b.com` never
 * trigger it). Null when there's none or when text immediately follows the caret.
 */
export function mentionQuery(text: string, caret = text.length): MentionQuery | null {
  const after = text.slice(caret)
  if (after && !/^\s/.test(after)) return null
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret))
  if (!match) return null
  const query = match[1] ?? ''
  return { query, start: caret - query.length - 1, end: caret }
}

/**
 * Filters mentionable attachments by `query`: names starting with it first, then names
 * containing it, then details/paths containing it (from 2+ chars), keeping existing order.
 */
export function filterMentions<T extends { name: string; detail?: string }>(
  items: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...items]
  const starts: T[] = []
  const named: T[] = []
  const detailed: T[] = []
  for (const item of items) {
    const name = item.name.toLowerCase()
    if (name.startsWith(q)) starts.push(item)
    else if (name.includes(q)) named.push(item)
    else if (q.length > 1 && item.detail?.toLowerCase().includes(q)) detailed.push(item)
  }
  return [...starts, ...named, ...detailed]
}
