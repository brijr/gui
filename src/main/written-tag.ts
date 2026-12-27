/**
 * Finding the JSX tag that wrote an element, by what the element is. It names a tag only if no
 * other one in the file can have: one it can't read, or can't tell apart, counts as another.
 */

/** An element as React drew it last. Untrusted. */
export interface Look {
  tag: string
  /** Its props but `children`; null for a value that isn't a (short) string */
  props: Record<string, string | null>
  /** Its children, when they're one text */
  text: string | null
}

const MAX_TAGS = 20_000
/** An opening tag longer than this isn't read. */
const MAX_TAG = 5000

/** Where the tag starts, from `from` to `to`, that wrote the element; null unless it's sure. */
export function findWritten(
  source: string,
  look: Look,
  from = 0,
  to = source.length,
): number | null {
  if (/\bcreateElement\s*\(/.test(source)) return null
  let found: number | null = null
  let open = false
  let short = false
  let seen = 0
  let components: Set<string> | null = null
  const starts = /<([A-Za-z_$][\w$.:-]*)/g
  starts.lastIndex = from
  for (let m = starts.exec(source); m && m.index < to; m = starts.exec(source)) {
    if (++seen > MAX_TAGS) return null
    const name = m[1]
    if (name !== look.tag) {
      if (!/^(?:[A-Z_$][\w$]*|(?:this\.)?props\..+)$/.test(name)) continue
      if (/[\w$)]/.test(source[m.index - 1] ?? '')) continue // a type: `useRef<HTMLElement>`
    }
    const fit = fitOf(source, starts.lastIndex, name, look)
    if (!fit) continue
    if (name !== look.tag) {
      components ??= componentNames(source)
      if (components.has(name)) continue
    }
    if (fit === 'short') {
      short = true
      continue
    }
    if (found !== null) return null
    found = m.index
    open = fit === 'open'
  }
  // A component can give an element it's handed more props and classes (`cloneElement`): then the
  // tag that lacks them wrote it, not the one that can have any.
  return open && short ? null : found
}

/**
 * The names a file imports, or gives a component. Any other capitalized one can be a variable
 * with a tag in it (`const Tag = 'h1'`).
 */
function componentNames(source: string) {
  const names = new Set<string>()
  const declared =
    /\bimport\b([^;'"]{0,2000})\bfrom\b|\b(?:function|class)\s+([\w$]+)|\b(?:const|let|var)\s+([\w$]+)[^=;]{0,200}=\s*(?:async\b|function\b|\([^;]{0,500}?=>|(?:React\.)?(?:memo|forwardRef|lazy)\b|styled\b)/g
  for (const [, imported, named, given] of source.matchAll(declared))
    for (const name of (imported ?? named ?? given).match(/[\w$]+/g) ?? []) names.add(name)
  return names
}

/**
 * Whether the tag whose attributes start at `at` fits: what it spells out is the element's. It's
 * `open` when it can have more than that, and `short` when the element has more than it can.
 */
function fitOf(source: string, at: number, name: string, look: Look) {
  const tag = readAttributes(source, at)
  if (!tag) return 'open'
  let more = false
  for (const [key, value] of tag.attributes) {
    if (!(key in look.props)) return false
    const drawn = look.props[key]
    if (value === null || same(value, drawn)) continue
    if (key !== 'className' || !drawn?.includes(value)) return false
    more = true
  }
  // Build tools can add `data-…` of their own.
  const known = (key: string) => tag.attributes.has(key) || key.startsWith('data-')
  if (!tag.spread && !Object.keys(look.props).every(known)) more = true
  const fit = more ? 'short' : tag.spread ? 'open' : 'full'
  if (tag.closed) return fit
  const next = source.indexOf('<', tag.end)
  const inner = source.slice(tag.end, next)
  if (next < 0 || !inner.trim() || /[{}]/.test(inner)) return fit
  // It starts with words: they're all it holds, or it holds more than one text.
  const fits = source.startsWith(`</${name}`, next) ? same(inner, look.text) : look.text === null
  return fits && fit
}

/** Whether what's written is what React drew; character references aren't read. */
function same(written: string, drawn: string | null) {
  const collapse = (text: string) => text.replace(/\s+/g, ' ').trim()
  return written.includes('&') || (drawn !== null && collapse(written) === collapse(drawn))
}

/** The attributes from `at` to the tag's end, those a later `{...spread}` can't change. */
function readAttributes(source: string, at: number) {
  /** null: computed */
  const attributes = new Map<string, string | null>()
  let spread = false
  const end = at + MAX_TAG
  let i = at
  while (i < end && i < source.length) {
    if (/\s/.test(source[i])) i++
    else if (source[i] === '>') return { attributes, spread, closed: false, end: i + 1 }
    else if (source.startsWith('/>', i)) return { attributes, spread, closed: true, end: i + 2 }
    else if (source[i] === '{') {
      i = pastGroup(source, i, end)
      if (i < 0) return null
      spread = true
      attributes.clear()
    } else {
      const [all, key, value] =
        /^([\w$:.-]+)(?:\s*=\s*("[^"]*"|'[^']*'|\{))?/.exec(source.slice(i, end)) ?? []
      if (!all) return null
      i += all.length
      if (value === '{') i = pastGroup(source, i - 1, end)
      if (i < 0) return null
      if (key === 'key' || key === 'ref' || key === 'children') continue
      attributes.set(key, value === undefined || value === '{' ? null : value.slice(1, -1))
    }
  }
  return null
}

/** Past the `{…}` that opens at `at`; -1 when it isn't read, as with a pattern or a comment. */
function pastGroup(source: string, at: number, end: number): number {
  for (let i = at + 1; i < end && i < source.length; i++) {
    const c = source[i]
    if (c === '}') return i + 1
    if (c === '{') i = pastGroup(source, i, end) - 1
    else if (c === '`') i = pastTemplate(source, i, end) - 1
    else if (c === '"' || c === "'") {
      // An apostrophe in text, or a string that goes on
      const close = /\w/.test(source[i - 1]) ? -1 : source.indexOf(c, i + 1)
      if (close < 0 || /[\\\n]/.test(source.slice(i, close))) return -1
      i = close
    } else if (
      c === '/' &&
      (/[/*]/.test(source[i + 1]) || /[(,=:[!&|?{]\s?$/.test(source.slice(i - 2, i)))
    )
      return -1
    if (i < 0) return -1
  }
  return -1
}

function pastTemplate(source: string, at: number, end: number): number {
  for (let i = at + 1; i < end && i < source.length; i++) {
    if (source[i] === '`') return i + 1
    if (source[i] === '\\') i++
    else if (source.startsWith('${', i)) {
      i = pastGroup(source, i + 1, end) - 1
      if (i < 0) return -1
    }
  }
  return -1
}

export function lineAndColumn(source: string, at: number) {
  const before = source.slice(0, at)
  return { line: before.split('\n').length, column: at - before.lastIndexOf('\n') }
}
