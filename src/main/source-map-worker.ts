import { parentPort } from 'node:worker_threads'
import { type RawSourceMap, SourceMapConsumer } from 'source-map-js'
import { readCapped } from './capped-body'
import {
  type Build,
  type MappedPosition,
  type MapRequest,
  type PlaceInScript,
  withoutMarks,
} from './source-map-protocol'

interface IndexSourceMap {
  version: number | string
  sections: unknown[]
}
type SourceMapInput = RawSourceMap | IndexSourceMap
interface LoadedMap {
  consumer: SourceMapConsumer
  baseUrl: string
  /** Conservative charge for JSON plus decoded consumer structures, not exact heap usage. */
  bytes: number
}
const FETCH_TIMEOUT_MS = 3000
/** The app's server gives a map in milliseconds; a pick doesn't wait for one that hangs. */
const SERVED_TIMEOUT_MS = 700
const MAX_FETCH_BYTES = 32 * 1024 * 1024
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const CACHE_TTL_MS = 5000
const CACHE_MAX = 20
const CACHE_BYTES = 64 * 1024 * 1024
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])
const SCHEME = /^[a-z][a-z0-9+.-]*:/i
const SOURCE_MAPPING_URL = /\/[/*][#@]\s*sourceMappingURL\s*=\s*([^\s'"*]+)/g
const MapConsumer = SourceMapConsumer as unknown as new (map: SourceMapInput) => SourceMapConsumer
const mapCache = new Map<string, { expires: number; value: LoadedMap | null }>()

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

// --- source maps ---

/** Validates an explicit exact `scheme://host[:port]` origin; rejects wildcards or paths. */
function exactAllowedOrigin(origin: string | undefined): string | null {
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

/**
 * Only loopback hosts or an exact approved remote origin (`allowedOrigin`) may be fetched.
 * Strict origin equality: never wildcards, never other ports or hosts.
 */
export function isAllowedSourceMapUrl(url: URL, allowedOrigin?: string): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  if (allowedOrigin !== undefined) {
    const exact = exactAllowedOrigin(allowedOrigin)
    return exact !== null && url.origin === exact
  }
  return LOCAL_HOSTS.has(url.hostname)
}

export async function fetchText(
  url: string,
  allowedOrigin?: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<string | null> {
  try {
    let current = new URL(url)
    if (!isAllowedSourceMapUrl(current, allowedOrigin)) return null
    const initialOrigin = current.origin
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // Follow redirects manually and ONLY while staying on the exact same origin.
      const res = await fetchImpl(current, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      })
      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get('location')
        await res.body?.cancel()
        if (!location || hop === MAX_REDIRECTS) return null
        const next = new URL(location, current)
        if (next.origin !== initialOrigin || !isAllowedSourceMapUrl(next, allowedOrigin)) {
          return null
        }
        current = next
        continue
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel()
        return null
      }
      return await readCapped(res.body, MAX_FETCH_BYTES)
    }
    return null
  } catch {
    return null
  }
}

function resolveUrl(ref: string, base: string): string {
  try {
    return new URL(ref, base).href
  } catch {
    return ref
  }
}

function lastSourceMappingUrl(code: string): string | null {
  let last: string | null = null
  for (const match of code.matchAll(SOURCE_MAPPING_URL)) last = match[1] ?? last
  return last
}

function decodeDataUrl(url: string): string | null {
  const comma = url.indexOf(',')
  if (comma < 0) return null
  const meta = url.slice('data:'.length, comma)
  const payload = url.slice(comma + 1)
  if (/;base64$/i.test(meta)) return Buffer.from(payload, 'base64').toString('utf8')
  return safeDecode(payload)
}

function isSourceMapInput(value: unknown): value is SourceMapInput {
  if (typeof value !== 'object' || value === null) return false
  if ('sections' in value) return Array.isArray(value.sections)
  return (
    'mappings' in value &&
    typeof value.mappings === 'string' &&
    'sources' in value &&
    Array.isArray(value.sources)
  )
}

async function fetchMap(
  scriptUrl: string,
  allowedOrigin?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LoadedMap | null> {
  const code = await fetchText(scriptUrl, allowedOrigin, fetchImpl)
  return readMap(code, scriptUrl, allowedOrigin, fetchImpl)
}

async function readMap(
  code: string | null,
  scriptUrl: string,
  allowedOrigin: string | undefined,
  fetchImpl: typeof fetch,
): Promise<LoadedMap | null> {
  const ref = code === null ? null : lastSourceMappingUrl(code)
  if (!ref) return null

  let text: string | null
  let baseUrl = scriptUrl
  if (ref.startsWith('data:')) {
    text = decodeDataUrl(ref)
  } else {
    baseUrl = new URL(ref, scriptUrl).href
    // Maps must come from the same server as the script that referenced them.
    if (new URL(baseUrl).origin !== new URL(scriptUrl).origin) return null
    text = await fetchText(baseUrl, allowedOrigin, fetchImpl)
  }
  if (text === null || Buffer.byteLength(text) > MAX_FETCH_BYTES) return null

  return parseAgain(text, baseUrl)
}

let lastRead: { text: string; map: LoadedMap } | null = null

/** `parseMap`, but one that reads the same as the last is only taken apart once. */
function parseAgain(text: string, baseUrl: string): LoadedMap | null {
  if (lastRead?.text === text && lastRead.map.baseUrl === baseUrl) return lastRead.map
  const map = parseMap(text, baseUrl)
  lastRead = map && map.bytes <= CACHE_BYTES ? { text, map } : null
  return map
}

function parseMap(text: string, baseUrl: string): LoadedMap | null {
  const raw: unknown = JSON.parse(text.replace(/^\)\]\}'[^\n]*\n/, '')) // strip XSSI prefix
  if (!isSourceMapInput(raw)) return null
  return { consumer: new MapConsumer(raw), baseUrl, bytes: Buffer.byteLength(text) * 4 }
}

async function loadMap(
  scriptUrl: string,
  allowedOrigin?: string,
  fetchImpl: typeof fetch = fetch,
  since = 0,
): Promise<LoadedMap | null> {
  const now = Date.now()
  for (const [key, entry] of mapCache) if (entry.expires <= now) mapCache.delete(key)
  const cacheKey = `${exactAllowedOrigin(allowedOrigin) ?? ''}\0${since}\0${scriptUrl}`
  if (fetchImpl === fetch) {
    const hit = mapCache.get(cacheKey)
    if (hit) return hit.value
  }
  const value = await fetchMap(scriptUrl, allowedOrigin, fetchImpl).catch(() => null)
  // An oversized map may be used once, but is never retained by the cache.
  if (fetchImpl === fetch && (!value || value.bytes <= CACHE_BYTES)) {
    mapCache.set(cacheKey, { expires: Date.now() + CACHE_TTL_MS, value })
    let bytes = [...mapCache.values()].reduce((sum, entry) => sum + (entry.value?.bytes ?? 0), 0)
    while (mapCache.size > CACHE_MAX || bytes > CACHE_BYTES) {
      const oldest = mapCache.keys().next().value
      if (oldest === undefined) break
      bytes -= mapCache.get(oldest)?.value?.bytes ?? 0
      mapCache.delete(oldest)
    }
  }
  return value
}

export async function mapPosition(
  scriptUrl: string,
  line: number,
  column: number,
  allowedOrigin?: string,
  fetchImpl: typeof fetch = fetch,
  since?: number,
): Promise<MappedPosition | null> {
  const loaded = await loadMap(scriptUrl, allowedOrigin, fetchImpl, since)
  return loaded && original(loaded, line, column)
}

function original(loaded: LoadedMap, line: number, column: number): MappedPosition | null {
  // V8 columns are 1-based, source-map columns 0-based
  const generated = { line, column: Math.max(0, column - 1) }
  for (const bias of [
    SourceMapConsumer.GREATEST_LOWER_BOUND,
    SourceMapConsumer.LEAST_UPPER_BOUND,
  ]) {
    const pos: { source: string | null; line: number | null; column: number | null } =
      loaded.consumer.originalPositionFor({ ...generated, bias })
    if (!pos.source || pos.line === null || pos.line < 1) continue
    // sourceRoot is already applied by the consumer; resolve what's still relative
    const source =
      SCHEME.test(pos.source) || pos.source.startsWith('/')
        ? pos.source
        : resolveUrl(pos.source, loaded.baseUrl)
    return { source, line: pos.line, column: pos.column == null ? undefined : pos.column + 1 }
  }
  return null
}

/** Whether `script` has the code around the element where the page has it. */
function isInPlace(script: string, { line, column, within }: PlaceInScript) {
  const offsetOf = (line: number, column: number) => {
    let start = 0
    for (let i = 1; i < line; i++) {
      start = script.indexOf('\n', start) + 1
      if (start === 0) return Number.NaN
    }
    return start + column - 1
  }
  const at = offsetOf(line, column)
  return within.some(({ code, ...its }) => {
    // V8's place for a function is its bracket; for an arrow or a class it's the start.
    const head = /^(?:async\s+)?function\b[^(\n]*(?=\()/.exec(code)?.[0].length ?? 0
    const start = offsetOf(its.line, its.column) - head
    return start <= at && at < start + code.length && script.startsWith(code, start)
  })
}

/**
 * Whether the script, as it's served now, has `code` in it and was built from `source`. With `at`,
 * also whether the element is made in that code there, and by the map at the place found: saving
 * one file moves the others of its script (Next.js), and a server can miss a save.
 */
export async function isBuiltFrom(
  scriptUrl: string,
  { code, source, file, marked, at }: Build,
  fetchImpl: typeof fetch = fetch,
  allowedOrigin?: string,
): Promise<boolean> {
  const script = await fetchText(scriptUrl, allowedOrigin, fetchImpl)
  if (!script || (at ? !isInPlace(script, at) : code !== null && !script.includes(code)))
    return false
  const map = await readMap(script, scriptUrl, allowedOrigin, fetchImpl)
  if (!map) return false
  const { sources } = map.consumer as unknown as { sources: string[] }
  // Of the files in one script, two can read the same: React notes in the code which it is.
  const named = /\bfileName: "\[project\]\/([^"\n]+)"/.exec(code ?? '')?.[1]
  const isIts = (name = '') => sources.length === 1 || safeDecode(`/${name}`).endsWith(`/${file}`)
  if (!at && !isIts(named)) return false
  const place = at && original(map, at.line, at.column)
  if (place && !(isIts(place.source) && place.line === at.found.line)) return false
  if (at && place?.column !== at.found.column) return false
  const plain = (text: string) => (marked ? withoutMarks(text) : text)
  const text = plain(source)
  const all = sources.filter(isIts).map((name) => map.consumer.sourceContentFor(name, true))
  const its = all.find((built) => built && plain(built) === text)
  if (!its) return false
  // A mark before it in its line: its column is another one in the file.
  const before = (text: string) =>
    text.split(/\r?\n/)[(place?.line ?? 1) - 1]?.slice(0, place?.column)
  if (at && before(its) !== before(source)) return false
  // A map of its own is read after the script: a save in between makes them of two versions.
  if (map.baseUrl === scriptUrl) return true
  return (await fetchText(scriptUrl, allowedOrigin, fetchImpl)) === script
}

let lastServed: { url: string; text: string; map: LoadedMap } | null = null

/**
 * A position in code the app's server runs, by the map it gives of it at `mapUrl`. The map is
 * asked for every time, as each save can change it, and only read again when it did change.
 */
export async function mapServedPosition(
  mapUrl: string,
  line: number,
  column: number,
  fetchImpl: typeof fetch = fetch,
  allowedOrigin?: string,
): Promise<MappedPosition | null> {
  const text = await fetchText(mapUrl, allowedOrigin, fetchImpl, SERVED_TIMEOUT_MS)
  if (!text) return null
  let map = lastServed?.url === mapUrl && lastServed.text === text ? lastServed.map : null
  if (!map) {
    map = parseMap(text, mapUrl)
    if (!map) return null
    lastServed = map.bytes <= CACHE_BYTES ? { url: mapUrl, text, map } : null
  }
  const at: { source: string | null; line: number | null; column: number | null } =
    map.consumer.originalPositionFor({ line, column: Math.max(0, column - 1) })
  if (!at.source || at.line === null || at.column === null) return null
  const content = map.consumer.sourceContentFor(at.source, true)
  return { source: at.source, line: at.line, column: at.column + 1, content }
}

/** Answers with what main has read (`MapRequest.given`), and with nothing else. */
export function fetchGiven(given: Record<string, string>): typeof fetch {
  const answer = async (url: string | URL | Request) => {
    const text = Object.hasOwn(given, String(url)) ? given[String(url)] : undefined
    return new Response(text ?? null, { status: text === undefined ? 404 : 200 })
  }
  return Object.assign(answer, { preconnect: () => undefined })
}

// Node.js takes a while over its first fetch: have it behind us before the first pick.
if (parentPort) void fetch('data:,').catch(() => undefined)

parentPort?.on('message', async (request: MapRequest) => {
  const { scriptUrl, line, column, allowedOrigin, served, since, build, given } = request
  const from = given ? fetchGiven(given) : fetch
  try {
    const result = build
      ? await isBuiltFrom(scriptUrl, build, from, allowedOrigin)
      : served
        ? await mapServedPosition(scriptUrl, line, column, from, allowedOrigin)
        : await mapPosition(scriptUrl, line, column, allowedOrigin, from, since)
    parentPort?.postMessage({ result })
  } catch {
    // Malformed/unavailable maps fall back to approximate locations in the caller.
    parentPort?.postMessage({ result: null })
  }
})
