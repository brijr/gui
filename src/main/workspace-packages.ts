import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, sep } from 'node:path'
import type { PackageManager } from '../shared/types'
import { matchesGlob, readPackageJson } from './project'

/*
 * The packages an install in a workspace reaches, for the scripts it runs in them. The project
 * writes the patterns and isn't trusted yet, so what Gui can't follow is `missed` rather than left
 * out without a word, and a package that may or may not be one counts. (`expandPatterns` finds the
 * apps to offer instead, and only by simple patterns.)
 */

/** Looked through at most, so a huge monorepo (or one made up to be) doesn't hold up the card. */
const MAX_FOLDERS = 50_000
const MAX_PACKAGES = 2000
/** Patterns, with each `{a,b}` as two, and how long one may be */
const MAX_PATTERNS = 200
const MAX_PATTERN = 200
const MAX_YAML_BYTES = 256 * 1024
/** Files and folders read at once */
const BATCH = 64

export interface WorkspacePackages {
  /** Where each package really is, relative to the project, with `/` on Windows too */
  dirs: string[]
  /** What may hold more of them: a link or pattern leading outside, one Gui can't read, too many */
  missed: string[]
}

/** The workspace packages of the package.json in `base` (relative to `root`, '' for itself). */
export async function workspacePackages(
  root: string,
  base: string,
  packageManager: PackageManager,
): Promise<WorkspacePackages> {
  const { patterns, missed } = await declaredPatterns(join(root, base), packageManager)
  const look = new Look(await realpath(root).catch(() => root), missed)
  const left: { segments: string[]; at: number }[] = []
  const wanted: { segments: string[]; at: number }[] = []
  for (const [at, raw] of patterns.entries()) {
    const bangs = /^!*/.exec(raw)?.[0].length ?? 0
    const pattern = raw.slice(bangs)
    const out = bangs % 2 === 1
    for (const each of withoutBraces(pattern) ?? [null]) {
      const segments = each === null ? null : segmentsOf(base, each)
      // One left out that Gui can't read, or that starts with `/`, which not every tool goes by:
      // its packages stay in the list.
      if (out) segments && !pattern.startsWith('/') && left.push({ segments, at })
      else if (segments) wanted.push({ segments, at })
      else missed.push(pattern)
    }
  }
  const dirs = new Set<string>()
  for (const { segments } of wanted) for (const dir of await look.find(segments)) dirs.add(dir)
  dirs.delete(base)
  // Yarn 1 doesn't leave any out, npm not what a later pattern names, and a package behind a
  // link has more than one path to go by.
  const leaves =
    packageManager === 'yarn' || look.linked
      ? []
      : left.filter(
          (each) =>
            !wanted.some(
              ({ segments, at }) => at > each.at && matchesPath(each.segments, segments),
            ),
        )
  const found = [...dirs]
    .filter((dir) => !leaves.some(({ segments }) => matchesPath(segments, dir.split('/'))))
    .sort()
  if (found.length > MAX_PACKAGES) missed.push('packages')
  return { dirs: found.slice(0, MAX_PACKAGES), missed }
}

/** Runs `each` over `items`, a batch at a time, in order. */
export async function inBatches<T, R>(items: T[], each: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (let i = 0; i < items.length; i += BATCH) {
    results.push(...(await Promise.all(items.slice(i, i + BATCH).map(each))))
  }
  return results
}

/** The search of one project: what's left of its budget, and what it couldn't look at. */
class Look {
  /** A link, or a name in other letter case, was on the way to something in the project. */
  linked = false
  private left = MAX_FOLDERS

  constructor(
    /** Its real path */
    private root: string,
    private missed: string[],
  ) {}

  /** The folders `segments` name, a level at a time so that a cut always falls in one place. */
  async find(segments: string[]): Promise<string[]> {
    const found: string[] = []
    const seen = new Set<string>()
    let level = [{ dir: '', at: 0 }]
    while (level.length > 0) {
      const steps = level.filter(({ dir, at }) => {
        const key = `${at} ${dir}`
        return !seen.has(key) && seen.add(key)
      })
      this.left -= steps.filter(({ at }) => at < segments.length).length
      if (this.left < 0) {
        this.missed.push('folders')
        return found
      }
      const next = await inBatches(steps, async ({ dir, at }) => {
        const segment = segments[at]
        if (segment === undefined) {
          found.push(dir)
          return []
        }
        if (segment === '**') {
          const below = (await this.children(dir, '*')).map((child) => ({ dir: child, at }))
          return [{ dir, at: at + 1 }, ...below]
        }
        const into = /[*?]/.test(segment)
          ? await this.children(dir, segment)
          : [await this.folder(posix.join(dir, segment))]
        return into.flatMap((child) => (child === null ? [] : [{ dir: child, at: at + 1 }]))
      })
      level = next.flat()
    }
    return found
  }

  private async children(dir: string, pattern: string): Promise<string[]> {
    let entries: Dirent[]
    try {
      entries = await readdir(join(this.root, dir), { withFileTypes: true })
    } catch {
      return []
    }
    const named = entries.filter(
      ({ name }) =>
        name !== 'node_modules' &&
        (!name.startsWith('.') || pattern.startsWith('.')) &&
        // Package managers go by the disk's letter case or their own; either counts.
        matchesGlob(pattern.toLowerCase(), name.toLowerCase()),
    )
    const found: (string | null)[] = []
    for (const entry of named.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = posix.join(dir, entry.name)
      if (entry.isDirectory()) found.push(path)
      else if (entry.isSymbolicLink()) found.push(await this.folder(path))
    }
    return found.filter((path) => path !== null)
  }

  /** Where the folder at `path` really is; null when it isn't one, or is outside the project. */
  private async folder(path: string): Promise<string | null> {
    try {
      const real = await realpath(join(this.root, path))
      if (!(await stat(real)).isDirectory()) return null
      const rel = relative(this.root, real)
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        this.missed.push(path)
        return null
      }
      const inside = rel.split(sep).join('/')
      if (inside !== path) this.linked = true
      return inside
    } catch {
      return null
    }
  }
}

/** `packages/*` from `base` on; null for one that leads outside or that Gui doesn't follow. */
function segmentsOf(base: string, pattern: string): string[] | null {
  if (pattern.length > MAX_PATTERN || /[[({\\]/.test(pattern)) return null
  const wild = pattern.search(/[*?]/)
  if (wild >= 0 && pattern.slice(wild).split('/').includes('..')) return null
  const path = posix.join(base, pattern)
  if (path === '..' || path.startsWith('../')) return null
  return path
    .split('/')
    .filter((each, i, all) => each && each !== '.' && !(each === '**' && all[i - 1] === '**'))
}

/** Whether a pattern that leaves packages out names `path`, one segment at a time. */
function matchesPath(pattern: string[], path: string[]): boolean {
  // Which places in `pattern` the path so far can have come to.
  const past = (place: number) => (pattern[place] === '**' ? [place, place + 1] : [place])
  let places = new Set(past(0))
  for (const name of path) {
    const next = [...places].flatMap((place) => {
      const segment = pattern[place]
      if (segment === undefined) return []
      if (name.startsWith('.') && !segment.startsWith('.')) return []
      if (segment === '**') return past(place)
      return matchesGlob(segment, name) ? past(place + 1) : []
    })
    places = new Set(next)
  }
  return places.has(pattern.length)
}

/** `{apps,packages}/*` as `apps/*` and `packages/*`; null for braces that say anything else. */
function withoutBraces(pattern: string): string[] | null {
  const done: string[] = []
  const rest = [pattern]
  for (let next = rest.pop(); next !== undefined; next = rest.pop()) {
    const open = next.indexOf('{')
    if (open < 0) {
      done.push(next)
      continue
    }
    const close = next.indexOf('}', open)
    const parts = next.slice(open + 1, close).split(',')
    if (close < 0 || parts.length < 2 || parts.some((part) => part.includes('{'))) return null
    if (done.length + rest.length + parts.length > MAX_PATTERNS) return null
    for (const part of parts) rest.push(next.slice(0, open) + part + next.slice(close + 1))
  }
  return done
}

/**
 * The patterns the package manager goes by: package.json's `workspaces`, and for pnpm (and Bun,
 * which takes them too) pnpm-workspace.yaml's `packages`.
 */
async function declaredPatterns(dir: string, packageManager: PackageManager) {
  const missed: string[] = []
  const declared = (await readPackageJson(dir))?.workspaces
  const list =
    declared && typeof declared === 'object' && 'packages' in declared
      ? declared.packages
      : declared
  const patterns = (Array.isArray(list) ? list : []).filter((each) => typeof each === 'string')
  if (list && !Array.isArray(list)) missed.push('workspaces')
  if (packageManager === 'pnpm' || packageManager === 'bun') {
    const listed = await yamlPatterns(join(dir, 'pnpm-workspace.yaml'))
    if (listed) patterns.push(...listed)
    else missed.push('pnpm-workspace.yaml')
  }
  if (patterns.length > MAX_PATTERNS) missed.push('patterns')
  return { patterns: patterns.slice(0, MAX_PATTERNS), missed }
}

async function yamlPatterns(file: string): Promise<string[] | null> {
  const info = await stat(file).catch(() => null)
  if (!info) return []
  if (!info.isFile() || info.size > MAX_YAML_BYTES) return null
  return packagesOf(await readFile(file, 'utf8').catch(() => '{'))
}

/**
 * The `packages:` list of a pnpm-workspace.yaml as people write them, a line each or in `[…]`;
 * null for any other YAML that could hold one. Each line is only looked at from its ends: a regex
 * that backtracks could be made to hold up Gui.
 */
export function packagesOf(yaml: string): string[] | null {
  const items: string[] = []
  let listing = false
  for (const raw of yaml.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const hashes = [raw.indexOf(' #'), raw.indexOf('\t#')].filter((at) => at >= 0)
    const line = (hashes.length > 0 ? raw.slice(0, Math.min(...hashes)) : raw).trimEnd()
    const text = line.trimStart()
    if (!text || text.startsWith('#') || line === '---') continue
    // Goes on with the key before; a list's items and the end of `[…]` may start the line too.
    if (text !== line || /^(?:- |-$|\])/.test(line)) {
      if (listing) items.push(text)
      continue
    }
    const colon = line.indexOf(':')
    const key = line.slice(0, colon).trimEnd()
    if (colon < 0 || !/^(?:[\w-]+|"[\w-]+"|'[\w-]+')$/.test(key)) return null
    listing = /^\W?packages\W?$/.test(key)
    const value = line.slice(colon + 1).trimStart()
    if (listing && value) items.push(value)
  }
  if (items.length === 0) return []
  const flow = items.join(' ')
  const listed = flow.startsWith('[')
    ? flow.endsWith(']')
      ? flow.slice(1, -1).replace(/,\s?$/, '').split(',')
      : null
    : items.every((item) => item.startsWith('- '))
      ? items.map((item) => item.slice(2))
      : null
  const values = listed?.map(plainValue)
  return values?.every((value) => value !== null) ? values.filter(Boolean) : null
}

/** A YAML value in quotes or none; null for one that means something else (an alias, a tag). */
function plainValue(text: string): string | null {
  const value = text.trim()
  const quote = value[0]
  if (quote === '"' || quote === "'") {
    const inner = value.slice(1, -1)
    return value.length > 1 && value.endsWith(quote) && !inner.includes(quote) ? inner : null
  }
  return /^[&*!|>%@`{}[\]"'-]|: |["']/.test(value) ? null : value
}
