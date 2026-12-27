import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

/*
 * Checking a place a page names for an element (Svelte, Preact, Astro) against the file as it
 * is now. A dev server can leave old places on the page: Svelte's skips the update when an edit
 * only moved lines, and between a save and its update every page is a version behind.
 */

/** Where an element's opening tag starts, both from 1. */
export interface WrittenPlace {
  line: number
  column: number
  tag: string
}

const MAX_SOURCE_BYTES = 2_000_000
/** The longest opening tag that's read, in characters and lines */
const MAX_TAG = 8000
const MAX_TAG_LINES = 200

/** The lines of a source file really inside the project, no link out of it; null for others. */
export async function sourceLines(projectRoot: string, file: string): Promise<string[] | null> {
  try {
    const root = await realpath(projectRoot)
    const path = await realpath(join(root, file))
    const inside = relative(root, path)
    if (!inside || inside.split(sep)[0] === '..' || isAbsolute(inside)) return null
    const info = await stat(path)
    if (!info.isFile() || info.size > MAX_SOURCE_BYTES) return null
    return (await readFile(path, 'utf8')).split('\n')
  } catch {
    return null
  }
}

/** The file from `line` and `column` on, as far as a tag is read. */
export function sourceFrom(lines: string[], line: number, column: number): string {
  const first = lines[line - 1]
  if (first === undefined || column < 1) return ''
  // No more than is read: a file's lines can be huge.
  let rest = first.slice(column - 1, column - 1 + MAX_TAG)
  for (const next of lines.slice(line, line + MAX_TAG_LINES)) {
    if (rest.length >= MAX_TAG) break
    rest += `\n${next.slice(0, MAX_TAG)}`
  }
  return rest.slice(0, MAX_TAG)
}

/** Whether `<tag` starts at `at`, the name in full. */
const opensTag = (source: string, tag: string, at: number) =>
  source.startsWith(`<${tag}`, at) && /[\s/>]/.test(source[at + tag.length + 1] ?? '')

/**
 * Where the opening tag at `at` ends, past its `>`. A `>` in a string or in braces doesn't end
 * it. Null when it doesn't end, or is written in a way that isn't read here.
 */
export function openingTagEnd(source: string, tag: string, at = 0): number | null {
  if (!opensTag(source, tag, at)) return null
  for (let i = at + tag.length + 1; i < source.length; i++) {
    const char = source[i]
    if (char === '>') return i + 1
    if (char === '{') i = bracesEnd(source, i) - 1
    else if (char === '"' || char === "'" || char === '`') {
      // In quotes, braces can hold quotes of their own (Svelte); elsewhere they're only text.
      let braces = char !== '`'
      for (i++; i < source.length && source[i] !== char; i++) {
        if (source[i] !== '{' || !braces) continue
        const end = bracesEnd(source, i)
        braces = end <= source.length
        if (braces) i = end - 1
      }
    }
  }
  return null
}

/** Past the `}` that closes the `{` at `at`; past the end of `source` when nothing does. */
function bracesEnd(source: string, at: number): number {
  let depth = 0
  for (let i = at; i < source.length; i++) {
    const char = source[i]
    if (char === '{') depth++
    else if (char === '}' && --depth === 0) return i + 1
    else if (char === '"' || char === "'" || char === '`') {
      for (i++; i < source.length && source[i] !== char; i++) if (source[i] === '\\') i++
    }
  }
  return source.length + 1
}

/**
 * Whether the file still has the element at `place`, all told: its tag is right there, and so is
 * the tag of each of the `others`, elements near it from the same file, as an edit moves those
 * below it. Between two that look the same, the tag alone says nothing. And the words written
 * in it, if it's all words, are the `text` the page shows.
 */
export function stillThere(
  lines: string[],
  place: WrittenPlace,
  others: WrittenPlace[],
  text: string,
): boolean {
  const there = ({ line, column, tag }: WrittenPlace) =>
    opensTag(`${lines[line - 1] ?? ''}\n`, tag, column - 1)
  if (![place, ...others].every(there)) return false
  const source = sourceFrom(lines, place.line, place.column)
  const end = openingTagEnd(source, place.tag)
  if (end === null) return false
  if (source[end - 2] === '/') return true
  const words = /^([^<{]*)<\//.exec(source.slice(end))?.[1]
  if (!words?.trim() || words.includes('&')) return true
  return collapse(words) === collapse(text)
}

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim()
