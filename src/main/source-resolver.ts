import { realpathSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BackgroundWorker } from './background-worker'
import { mappedName } from './mapped-drive'
import type { Build, MappedPosition, MapRequest } from './source-map-protocol'

export interface StackFrame {
  url: string
  line: number
  column: number
  functionName?: string
}

export interface SourceLocation {
  file: string // POSIX path relative to projectRoot
  line: number // 1-based
  column?: number // 1-based if known
  approximate: boolean // true when no real source map was applied
  /** Only a hot update's name says the file: Gui itself writes nothing there. */
  swapped?: true
  atTag?: true // the element's own tag starts right there, in the file as it is now
}

/** The picked element as React drew it last; what its own source spells out has to fit. */
export interface DrawnElement {
  tag: string
  id: string | null
  className: string | null
  /** Its children, when they're one text */
  text: string | null
}

/**
 * What the app answers at `url`, read as its page would read it: a name such as https://myapp.test
 * is looked up, and its certificate trusted, by Chromium (name-guard.ts). Null when it can't be.
 */
export type ReadFromApp = (url: string) => Promise<string | null>

export interface ResolveOptions {
  /** Exact `scheme://host[:port]` origin approved for remote source-map fetching. */
  allowedOrigin?: string
  /**
   * Remote dev server: files live on the remote machine, not Gui's local disk, so skip local
   * `realpathSync` / `stat` checks after normalizing/mapping paths.
   */
  remote?: boolean
  /** The app's `origin` is at a name such as https://myapp.test: how scripts there are read. */
  read?: ReadFromApp
  /** Optional mapper override for unit testing without spawning a worker. */
  map?: (
    scriptUrl: string,
    line: number,
    column: number,
    allowedOrigin?: string,
    since?: number,
  ) => Promise<MappedPosition | null>
  /** When the page began to load */
  since?: number
  /** Has the last word on the place `resolveStack` found by `frame`. */
  check?: (found: SourceLocation, frame: StackFrame) => SourceLocation | Promise<SourceLocation>
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])

function exactOrigin(origin: string | undefined): string | null {
  if (!origin) return null
  try {
    const parsed = new URL(origin)
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      parsed.origin === 'null'
    ) {
      return null
    }
    return parsed.origin === origin ? parsed.origin : null
  } catch {
    return null
  }
}

const FRAME_WITH_FN = /^\s*at\s+(?<fn>.+?)\s+\((?<url>.+):(?<line>\d+):(?<col>\d+)\)\s*$/
const FRAME_BARE = /^\s*at\s+(?:async\s+)?(?<url>\S.*):(?<line>\d+):(?<col>\d+)\s*$/
const SCHEME = /^[a-z][a-z0-9+.-]*:/i
const WINDOWS_ABS = /^[a-z]:\//i

const FRAMEWORK_URL = new RegExp(
  [
    '^node:',
    '/node_modules/',
    'node_modules_', // Turbopack chunk names
    '/\\.vite/deps/',
    '/@vite/',
    '/@react-refresh',
    '/@id/',
    'react-dom',
    'react[-_]jsx[-_](?:dev[-_])?runtime',
    'react-server-dom',
    '/next/dist/',
    '\\[turbopack\\]',
    '/_next/static/chunks/(?:turbopack-|webpack[.-]|main-app[.-]|main[.-]|framework[.-]|polyfills[.-]|react-refresh[.-])',
  ].join('|'),
)
const FRAMEWORK_FN = /(?:^|\.)(?:jsxDEV|jsxs?|createElement|jsxWithValidation\w*)$/

const mapWorker = new BackgroundWorker<MapRequest, MappedPosition | boolean | null>(
  new URL(
    import.meta.url.endsWith('.ts') ? './source-map-worker.ts' : './source-map-worker.js',
    import.meta.url,
  ),
)

export function parseStack(stack: string): StackFrame[] {
  const frames: StackFrame[] = []
  for (const raw of stack.split('\n')) {
    const withFn = FRAME_WITH_FN.exec(raw)
    const groups = (withFn ?? FRAME_BARE.exec(raw))?.groups
    const url = groups?.url
    const line = Number(groups?.line)
    const column = Number(groups?.col)
    if (!url || !Number.isFinite(line) || !Number.isFinite(column)) continue
    // eval frames report positions inside the eval'd code, not the script
    if (url.includes('eval at ') || url.includes('<anonymous>')) continue
    const frame: StackFrame = { url, line, column }
    const fn = withFn?.groups?.fn?.replace(/^async\s+/, '')
    if (fn) frame.functionName = fn
    frames.push(frame)
  }
  return frames
}

export function isFrameworkFrame(frame: StackFrame): boolean {
  if (FRAMEWORK_URL.test(safeDecode(frame.url))) return true
  return frame.functionName !== undefined && FRAMEWORK_FN.test(frame.functionName)
}

export function normalizeSourcePath(
  source: string,
  projectRoot: string | null,
  remote = false,
): string | null {
  const roots = remote
    ? remoteProjectRoots(projectRoot)
    : projectRoot
      ? projectRoots(projectRoot)
      : []
  let s = source.trim().replace(/\\/g, '/')
  // Turbopack module idents can carry a " [app-client] (ecmascript)" suffix
  s = s.replace(/\s+\[[^\]]+\](?:\s+\([^)]*\))*\s*$/, '')
  const lower = s.toLowerCase()

  if (lower.startsWith('turbopack://')) {
    const rest = safeDecode(stripQuery(s.slice('turbopack://'.length))).replace(/^\/+/, '')
    return rest.startsWith('[project]/') ? cleanRelative(rest.slice('[project]/'.length)) : null
  }
  if (lower.startsWith('webpack-internal://')) {
    return fromWebpackPath(s.slice('webpack-internal://'.length).replace(/^\/+/, ''), roots, remote)
  }
  if (lower.startsWith('webpack://')) {
    let rest = s.slice('webpack://'.length)
    if (rest.startsWith('/')) {
      rest = rest.slice(1)
      if (!/^[.(]/.test(rest)) rest = `/${rest}` // webpack:///abs/path
    } else if (!rest.startsWith('.')) {
      rest = rest.replace(/^[^/]*\/?/, '') // drop namespace, e.g. _N_E
    }
    return fromWebpackPath(rest, roots, remote)
  }
  if (lower.startsWith('file://')) {
    try {
      const fsPath = remote
        ? safeDecode(new URL(stripQuery(s)).pathname)
        : fileURLToPath(stripQuery(s))
      return fromAbsolute(fsPath, roots, remote)
    } catch {
      return null
    }
  }
  if (/^https?:\/\//.test(lower)) {
    try {
      return fromRootedPath(safeDecode(new URL(s).pathname), roots, remote)
    } catch {
      return null
    }
  }
  if (SCHEME.test(s) && !WINDOWS_ABS.test(s)) return null

  s = stripQuery(s)
  if (s.startsWith('/') || WINDOWS_ABS.test(s)) return fromRootedPath(s, roots, remote)
  return cleanRelative(s)
}

/**
 * A filesystem path a page reported (absolute, or relative to the root) as a path
 * relative to `projectRoot`; null when it's outside the root or in node_modules.
 */
export function projectRelativePath(
  path: string,
  projectRoot: string | null,
  remote = false,
): string | null {
  const s = path.trim().replace(/\\/g, '/')
  const roots = remote
    ? remoteProjectRoots(projectRoot)
    : projectRoot
      ? projectRoots(projectRoot)
      : []
  if (s.startsWith('/') || WINDOWS_ABS.test(s)) return fromAbsolute(s, roots, remote)
  return SCHEME.test(s) ? null : cleanRelative(s)
}

/**
 * `origin` restricts which server we fetch scripts and maps from. Stacks come from
 * the previewed page, so without it a page could make us probe any loopback port.
 * `options.allowedOrigin` permits fetching from one exact remote dev-server origin.
 */
export async function resolveFrame(
  frame: StackFrame,
  projectRoot: string | null,
  origin?: string,
  options: ResolveOptions = {},
): Promise<SourceLocation | null> {
  try {
    const { url, line, column } = frame
    if (!Number.isInteger(line) || line < 1) return null
    const remote = options.remote === true
    const { read } = options
    const allowedOrigin = exactOrigin(read ? origin : options.allowedOrigin) ?? undefined

    if (/^webpack-internal:/i.test(url)) {
      return await locate(
        normalizeSourcePath(url, projectRoot, remote),
        line,
        undefined,
        true,
        projectRoot,
        remote,
      )
    }

    if (/^https?:/i.test(url)) {
      const parsed = new URL(url)
      const isAllowed = remote
        ? allowedOrigin !== undefined && parsed.origin === allowedOrigin
        : LOCAL_HOSTS.has(parsed.hostname) ||
          (allowedOrigin !== undefined && parsed.origin === allowedOrigin)
      if (!isAllowed) return null
      // Turbopack runs a hot update by the old file's name, whose map isn't of it; `id` says
      // the source.
      const swapped = /^\?id=(?:%255B|%5B|\[)project/i.test(parsed.search)
      if (swapped) {
        const id = safeDecode(safeDecode(parsed.search.slice('?id='.length).replace(/\+/g, ' ')))
        const file = normalizeSourcePath(`turbopack:///${id}`, projectRoot, remote)
        const found = await locate(file, 1, undefined, true, projectRoot, remote)
        return found && { ...found, swapped }
      }
      const mapper = options.map ?? (read ? mapWith(read) : mapPosition)
      const mapped =
        !origin || parsed.origin === origin
          ? await mapper(parsed.href, line, column, allowedOrigin, options.since)
          : null
      if (mapped) {
        const rel = normalizeSourcePath(mapped.source, projectRoot, remote)
        const loc = await locate(rel, mapped.line, mapped.column, false, projectRoot, remote)
        if (loc) return loc
      }
      // e.g. Vite serving /src/App.tsx without a usable map
      return await locate(
        normalizeSourcePath(url, projectRoot, remote),
        line,
        undefined,
        true,
        projectRoot,
        remote,
      )
    }

    if (/^file:/i.test(url) || isAbsolute(url) || (remote && url.startsWith('/'))) {
      return await locate(
        normalizeSourcePath(url, projectRoot, remote),
        line,
        undefined,
        true,
        projectRoot,
        remote,
      )
    }
    return null
  } catch {
    return null
  }
}

export async function resolveStack(
  stack: string,
  projectRoot: string | null,
  origin?: string,
  options: ResolveOptions = {},
): Promise<SourceLocation | null> {
  for (const frame of parseStack(stack)) {
    if (isFrameworkFrame(frame)) continue
    const loc = await resolveFrame(frame, projectRoot, origin, options)
    if (loc) return options.check ? options.check(loc, frame) : loc
  }
  return null
}

// --- server components (Next.js) ---

const BUILT_FILE = /\/\.next\/|\/server\/(?:edge\/)?chunks\//
/** What JSX is written in; whatever else a map names isn't read. */
const JSX_FILE = /\.[cm]?[jt]sx?$/i
const MAX_SOURCE_BYTES = 2_000_000
/** Packages can use each other's components; past this many, no more is asked. */
const MAX_ASKED = 5
/** All a pick waits for an answer, reading the map included; then it's as without one. */
const SERVED_WAIT_MS = 1000

/**
 * The name the app's server has for the code of a server component's frame; null for a frame
 * of anything else. React names a built file by `file://` and its bare path (on Windows by the
 * path alone), Node.js by its URL. The URL gets the map of the code that runs; the bare path
 * would get that of the file as it is now, which an edit can have moved on. Code an edit
 * swapped in (`?id=…`) already goes by its own URL.
 */
function serverScript(url: string): string | null {
  if (/^webpack-internal:\/\/\/\(rsc\)\//.test(url)) return url
  // Where Next.js builds, also with a `distDir` of the app's own; other servers aren't asked.
  if (!BUILT_FILE.test(url.replace(/\\/g, '/'))) return null
  if (/^file:.*\?id=/i.test(url)) return url
  const path = url.replace(/^file:\/\//i, '')
  if (!path.startsWith('/') && !WINDOWS_ABS.test(path.replace(/\\/g, '/'))) return null
  return pathToFileURL(path, { windows: !path.startsWith('/') }).href
}

export interface ServedOptions {
  projectRoot: string
  /** A monorepo's root, where an app's shared packages are; `projectRoot` is the app then. */
  repoRoot?: string
  /** The app's own server */
  origin: string
  drawn: DrawnElement
  /** The app is at a name of its own (`ResolveOptions.read`) */
  read?: ReadFromApp
  /** The server's answer, for tests without a worker */
  ask?: (url: string, line: number, column: number) => Promise<MappedPosition | null>
}

/**
 * Where a server component wrote the element, by the map the app's server gives of the code it
 * runs, as React's own tools ask for it; null whenever that isn't certain, and `resolveStack`
 * says what it can. Gui opens no built file or map the page names; it asks the app's origin, as
 * the page can. The place counts only if the source, inside the project, is still what was built
 * and holds the element right there: after an edit, the page, the map and the file can each be a
 * version apart, and a line off is a wrong one. The file is relative to `projectRoot`.
 */
export async function resolveServed(
  stack: string,
  { projectRoot, repoRoot, origin, drawn, read, ask = askWith(read) }: ServedOptions,
): Promise<SourceLocation | null> {
  const frames = parseStack(stack).filter((frame) => !isFrameworkFrame(frame))
  for (const { url, line, column } of frames.slice(0, MAX_ASKED)) {
    const script = serverScript(url)
    if (!script) return null
    const name = encodeURIComponent(script)
    const mapped = await ask(`${origin}/__nextjs_source-map?filename=${name}`, line, column)
    if (!mapped) return null
    // A package's own code: the frame that used it is next.
    if (safeDecode(mapped.source).split(/[\\/]/).includes('node_modules')) continue
    // Any other next frame is the code that called this one: never where the element is written.
    for (const root of [projectRoot, ...(repoRoot ? [repoRoot] : [])]) {
      const file = await sourceHolding(root, mapped, drawn)
      if (file === null) continue
      const { line, column } = mapped
      const path = relative(projectRoot, join(root, file)).split(sep).join('/')
      return { file: path, line, column, approximate: false, atTag: true }
    }
    return null
  }
  return null
}

/** The source `mapped` names, if it's in `root`, is what was built and has `drawn` there. */
async function sourceHolding(root: string, mapped: MappedPosition, drawn: DrawnElement) {
  const { line, column, content } = mapped
  const rel = normalizeSourcePath(mapped.source, root)
  if (!rel || !JSX_FILE.test(rel) || column === undefined) return null
  if (!content || content.length > MAX_SOURCE_BYTES) return null
  for (const file of candidatePaths(rel, root)) {
    const source = await readSource(root, file)
    if (source === null) continue
    if (sameLines(source) !== sameLines(content)) return null
    const at = source.split('\n').slice(line - 1, line + MAX_TAG_LINES)
    return holds(at.join('\n').slice(column - 1, column + MAX_TAG), drawn) ? file : null
  }
  return null
}

/**
 * Whether the JSX that starts `source` can have drawn `element`: a component, or a variable for
 * a tag, can draw anything. A tag of its own is that tag, and an id, classes or text it spells
 * out are the element's: it may be the neighbour that took its lines in an edit the page is
 * yet to show.
 */
function holds(source: string, element: DrawnElement): boolean {
  const name = /^<([\w$.:-]+)/.exec(source)?.[1]
  if (!name) return false
  if (!/^[a-z][^.]*$/.test(name)) return true
  if (name !== element.tag) return false
  const [tag, attributes] = OPENING_TAG.exec(source) ?? []
  if (tag === undefined) return true // written in a way that isn't read here
  if (!attributes.includes('...')) {
    const values = new Map(
      [...attributes.matchAll(ATTRIBUTE)].map(([, key, value]) => [key, value]),
    )
    for (const key of ['id', 'className'] as const) {
      const value = values.get(key)
      const written = value && !value.startsWith('{') ? value.slice(1, -1) : undefined
      if (values.has(key) ? differs(written, element[key]) : element[key] !== null) return false
    }
  }
  const text = tag.endsWith('/>') ? undefined : /^([^<{]*)<\//.exec(source.slice(tag.length))?.[1]
  return !text?.trim() || !differs(text, element.text)
}

const OPENING_TAG =
  /^<[\w$.:-]+((?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}))?|\s*\{\.{3}[^{}]*\})*)\s*\/?>/
const ATTRIBUTE = /\s+([\w:-]+)(?:=("[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}))?/g
const MAX_TAG_LINES = 60
const MAX_TAG = 4000

/** Whether text written in JSX (undefined: computed) isn't `drawn`; character references pass. */
function differs(written: string | undefined, drawn: string | null) {
  const collapse = (text: string) => text.replace(/\s+/g, ' ').trim()
  if (written === undefined || written.includes('&')) return false
  return drawn === null || collapse(written) !== collapse(drawn)
}

const sameLines = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')

/** A source file really inside the project (no link out of it, no package), if it's not huge. */
async function readSource(projectRoot: string, file: string): Promise<string | null> {
  try {
    const path = await realpath(join(projectRoot, file))
    if (fromAbsolute(path, [await realpath(projectRoot)]) === null) return null
    const info = await stat(path)
    return info.isFile() && info.size <= MAX_SOURCE_BYTES ? await readFile(path, 'utf8') : null
  } catch {
    return null
  }
}

// --- path helpers ---

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function stripQuery(value: string): string {
  return value.replace(/[?#].*$/, '')
}

const PROJECT_ROOTS_CACHE_MAX = 32
const projectRootsCache = new Map<string, string[]>()

function projectRoots(projectRoot: string): string[] {
  const roots = realRoots(projectRoot)
  const mapped = mappedName(resolve(projectRoot))
  return mapped ? [...roots, mapped] : roots
}

function realRoots(projectRoot: string): string[] {
  const abs = resolve(projectRoot)
  const cached = projectRootsCache.get(abs)
  if (cached) {
    projectRootsCache.delete(abs)
    projectRootsCache.set(abs, cached)
    return cached
  }
  let roots: string[]
  try {
    const real = realpathSync(abs)
    roots = real === abs ? [abs] : [abs, real]
  } catch {
    return [abs]
  }
  projectRootsCache.set(abs, roots)
  if (projectRootsCache.size > PROJECT_ROOTS_CACHE_MAX) {
    const oldest = projectRootsCache.keys().next().value
    if (oldest !== undefined) projectRootsCache.delete(oldest)
  }
  return roots
}

function remoteProjectRoots(projectRoot: string | null): string[] {
  const trimmed = projectRoot?.trim()
  if (!trimmed) return []
  const normalized = posix.normalize(trimmed.replace(/\\/g, '/')).replace(/\/+$/, '')
  return normalized ? [normalized] : []
}

function cleanRelative(value: string): string | null {
  const rel = posix.normalize(value.replace(/\\/g, '/')).replace(/^(?:\.\/)+/, '')
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || rel.startsWith('/'))
    return null
  if (WINDOWS_ABS.test(rel) || rel.split('/').includes('node_modules')) return null
  return rel
}

function cleanRemoteAbsolute(value: string): string | null {
  const normalized = posix.normalize(value.replace(/\\/g, '/'))
  if (!normalized || normalized === '/' || normalized.split('/').includes('node_modules'))
    return null
  if (normalized.split('/').includes('..')) return null
  return normalized
}

function relativeToRoots(abs: string, roots: string[], remote = false): string | null {
  if (remote) {
    const absPosix = posix.normalize(abs.replace(/\\/g, '/'))
    for (const root of roots) {
      const rel = posix.relative(root, absPosix)
      if (!rel || rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) continue
      return rel
    }
    return null
  }
  for (const root of roots) {
    const rel = relative(root, abs)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue
    return rel.split(sep).join('/')
  }
  return null
}

function fromAbsolute(abs: string, roots: string[], remote = false): string | null {
  const rel = relativeToRoots(abs, roots, remote)
  if (rel !== null) return cleanRelative(rel)
  if (remote && roots.length === 0) return cleanRemoteAbsolute(abs)
  return null
}

// A leading-slash path is either an absolute fs path or a dev-server URL path (Vite's /src/x.tsx)
function fromRootedPath(path: string, roots: string[], remote = false): string | null {
  if (path.startsWith('/@fs/')) return fromAbsolute(path.slice('/@fs'.length), roots, remote)
  if (path.startsWith('/@')) return null
  const rel = relativeToRoots(path, roots, remote)
  if (rel !== null) return cleanRelative(rel)
  if (WINDOWS_ABS.test(path)) return null
  const first = path.split('/')[1]
  if (
    roots.some((root) =>
      remote
        ? root.split('/').filter(Boolean)[0] === first
        : root.split(sep).filter(Boolean)[0] === first,
    )
  ) {
    return null
  }
  return cleanRelative(path.slice(1))
}

function fromWebpackPath(value: string, roots: string[], remote = false): string | null {
  const rest = stripQuery(value).replace(/^(?:\([^)]*\)\/)+/, '') // layer prefix, e.g. (app-pages-browser)/
  return rest.startsWith('/') ? fromAbsolute(rest, roots, remote) : cleanRelative(rest)
}

// Turbopack's [project] can be a monorepo root above projectRoot; also try stripping a leading
// run of segments that matches projectRoot's tail (apps/web/components/x.tsx → components/x.tsx)
function candidatePaths(rel: string, projectRoot: string): string[] {
  const out = [rel]
  const relSegs = rel.split('/')
  const rootSegs = resolve(projectRoot).split(sep).filter(Boolean)
  for (let k = Math.min(rootSegs.length, relSegs.length - 1); k >= 1; k--) {
    const tail = rootSegs.slice(-k)
    if (tail.every((seg, i) => seg === relSegs[i])) out.push(relSegs.slice(k).join('/'))
  }
  return out
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function locate(
  rel: string | null,
  line: number,
  column: number | undefined,
  approximate: boolean,
  projectRoot: string | null,
  remote = false,
): Promise<SourceLocation | null> {
  if (!rel) return null
  if (remote) {
    // A remote path is the other machine's say-so: one clean line, no controls or bidi marks.
    const file = rel
      .replace(/\p{Cf}+/gu, '')
      .replace(/[\s\p{Cc}\u2028\u2029]+/gu, ' ')
      .trim()
    if (!file) return null
    return column === undefined ? { file, line, approximate } : { file, line, column, approximate }
  }
  if (!projectRoot) return null
  for (const file of candidatePaths(rel, projectRoot)) {
    if (!(await isFile(join(projectRoot, file)))) continue
    return column === undefined ? { file, line, approximate } : { file, line, column, approximate }
  }
  return null
}

/** Main only exchanges small positions; parsing and map caches live in the worker. */
function mapPosition(
  scriptUrl: string,
  line: number,
  column: number,
  allowedOrigin?: string,
  since?: number,
) {
  return mapWorker
    .run({ scriptUrl, line, column, since, ...(allowedOrigin ? { allowedOrigin } : {}) })
    .then((result) => result as MappedPosition | null)
    .catch(() => null)
}

/**
 * Whether the app's server makes the script of `build.source`, with `build.code` in it. At a name
 * of the app's own, `read` reads it, as it does for maps.
 */
export async function isBuiltFrom(
  scriptUrl: string,
  build: Build,
  read?: ReadFromApp,
): Promise<boolean> {
  try {
    const from = read && (await readScript(read, scriptUrl))
    if (from === null) return false
    if (!(await mapWorker.run({ scriptUrl, line: 1, column: 1, build, ...from }))) return false
    // As there: the map was read after the script.
    if (!from || Object.keys(from.given).length === 1) return true
    return (await read(scriptUrl)) === from.given[scriptUrl]
  } catch {
    return false
  }
}

/** Someone is about to pick: the worker starts now, not at the first click. */
export function readySources() {
  void askServer('', 1, 1)
}

function askServer(scriptUrl: string, line: number, column: number) {
  const answer = mapWorker
    .run({ scriptUrl, line, column, served: true })
    .then((result) => result as MappedPosition | null)
    .catch(() => null)
  return Promise.race([answer, wait(SERVED_WAIT_MS, null, { ref: false })])
}

/** `askServer`, with the answer read by `read` where the app is at a name of its own. */
const askWith =
  (read: ReadFromApp | undefined): NonNullable<ServedOptions['ask']> =>
  async (scriptUrl, line, column) => {
    if (!read) return askServer(scriptUrl, line, column)
    const answer = async () => {
      const text = await read(scriptUrl)
      if (text === null) return null
      const allowedOrigin = new URL(scriptUrl).origin
      const given = { [scriptUrl]: text }
      const mapped = { scriptUrl, line, column, served: true, allowedOrigin, given }
      return (await mapWorker.run(mapped)) as MappedPosition | null
    }
    return Promise.race([answer().catch(() => null), wait(SERVED_WAIT_MS, null, { ref: false })])
  }

/** `mapPosition`, with the script and its map read by `read`; both from the same address. */
const mapWith =
  (read: ReadFromApp): NonNullable<ResolveOptions['map']> =>
  async (scriptUrl, line, column) => {
    const from = await readScript(read, scriptUrl)
    if (!from) return null
    const mapped = await mapWorker.run({ scriptUrl, line, column, ...from }).catch(() => null)
    return mapped as MappedPosition | null
  }

/** A script and the map it names, for the worker; both from the same address. */
async function readScript(read: ReadFromApp, scriptUrl: string) {
  const code = await read(scriptUrl)
  if (code === null) return null
  const allowedOrigin = new URL(scriptUrl).origin
  const given = { [scriptUrl]: code }
  const at = code.lastIndexOf('sourceMappingURL=')
  const ref = /^sourceMappingURL=([^\s'"*]+)/.exec(at < 0 ? '' : code.slice(at, at + 2048))?.[1]
  if (ref && !ref.startsWith('data:')) {
    const map = new URL(ref, scriptUrl)
    const text = map.origin === allowedOrigin ? await read(map.href) : null
    if (text !== null) given[map.href] = text
  }
  return { allowedOrigin, given }
}
