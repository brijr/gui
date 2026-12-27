/**
 * Finding the tag that wrote an element, in JSX or a Vue template, by what the element is. It
 * names one only if no other in the file can have: one it can't read, or can't tell apart, counts
 * as another.
 */

/** An element as React or Vue drew it last. Untrusted. */
export interface Look {
  tag: string
  /** Its props but `children`; null for a value that isn't a (short) string */
  props: Record<string, string | null>
  /** Its children, when they're one text */
  text: string | null
  /** Vue: props that whoever uses its component wrote, which land on its outermost element */
  given?: string[]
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
  vue = false,
): number | null {
  if (/\bcreateElement\s*\(/.test(source)) return null
  let found: number | null = null
  let open = false
  let short = false
  let seen = 0
  let components: Set<string> | null = null
  let variables: Set<string> | null = null
  const starts = /<([A-Za-z_$][\w$.:-]*)/g
  starts.lastIndex = from
  for (let m = starts.exec(source); m && m.index < to; m = starts.exec(source)) {
    if (++seen > MAX_TAGS) return null
    const name = m[1]
    if (vue) {
      if (name !== look.tag && name !== 'component') {
        if (!/[A-Z-]/.test(name)) continue
        variables ??= variableNames(source)
        if (!namesOf(name).some((one) => variables?.has(one))) continue
      }
    } else if (name !== look.tag) {
      if (!/^(?:[A-Z_$][\w$]*|(?:this\.)?props\..+)$/.test(name)) continue
      if (/[\w$)]/.test(source[m.index - 1] ?? '')) continue // a type: `useRef<HTMLElement>`
    }
    const fit = fitOf(source, starts.lastIndex, name, look, vue)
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

/** The same in the template of a .vue file. */
export function findInTemplate(source: string, look: Look): number | null {
  const open = /^[ \t]*<template\b([^>]*)>/m.exec(source)
  // Not HTML, tags left as they are, or a script that makes elements too
  if (!open || /\blang\s*=/.test(open[1]) || /\bv-pre\b|\blang=["']?[jt]sx/.test(source))
    return null
  if (/\b(?:h|createV[Nn]ode|createElement\w+)\s*\(/.test(source)) return null
  const from = open.index + open[0].length
  return findWritten(source, look, from, source.lastIndexOf('</template>'), true)
}

/** The names in a Vue file that can be a variable: declared, or given to the template by name. */
function variableNames(source: string) {
  const names = new Set<string>()
  const given = /\b(?:const|let|var)\b([^=;]{0,200})|\b([\w$]{1,100})['"]?\s{0,9}:/g
  for (const [, declared, named] of source.matchAll(given))
    for (const name of (declared ?? named).match(/[\w$]+/g) ?? []) names.add(name)
  return names
}

/** The names Vue looks for when a template says `<my-tag>`, or `<MyTag>`. */
function namesOf(tag: string) {
  const camel = tag.replace(/-(\w?)/g, (_, letter: string) => letter.toUpperCase())
  return [camel, camel[0].toUpperCase() + camel.slice(1)]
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
function fitOf(source: string, at: number, name: string, look: Look, vue: boolean) {
  const tag = vue ? readVueAttributes(source, at) : readAttributes(source, at)
  if (!tag) return 'open'
  const given = look.given ?? []
  let more = false
  for (const [key, value] of tag.attributes) {
    if (!(key in look.props)) return false
    const drawn = look.props[key]
    if (value === null || given.includes(key) || same(value, drawn)) continue
    if (!/^class(?:Name)?$/.test(key) || !drawn?.includes(value)) return false
    more = true
  }
  // Build tools can add `data-…` of their own.
  const known = (key: string) =>
    tag.attributes.has(key) || key.startsWith('data-') || given.includes(key)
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

/** The same in a Vue template, where `:name` is computed and a directive is no attribute. */
function readVueAttributes(source: string, at: number) {
  const text = source.slice(at, at + MAX_TAG)
  const attributes = new Map<string, string | null>()
  let spread = false
  const part = /\s*(?:(\/?>)|([^\s=>/"']+)(?:\s*=\s*("[^"]*"|'[^']*'))?)/y
  for (let m = part.exec(text); m; m = part.exec(text)) {
    const [, end, name, value = ''] = m
    if (end) {
      // Vue adds up every class there is.
      if (spread && attributes.has('class')) attributes.set('class', null)
      return { attributes, spread, closed: end === '/>', end: at + part.lastIndex }
    }
    const [, bound, key] = /^(v-bind:|:)?(.*)$/.exec(name) ?? []
    // `v-bind="…"`, `:[name]` and `:name.prop`
    if (name === 'v-bind' || (bound && /[[.]/.test(key))) spread = true
    else if (/^(?:[@#.]|v-|on|is$|key$|ref$)/.test(key)) continue
    else {
      // The build turns some addresses into others.
      const changes = key === 'style' || /^["'][.~@#]/.test(value)
      const computed = bound || changes || attributes.has(key)
      attributes.set(key, computed ? null : value.slice(1, -1))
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
