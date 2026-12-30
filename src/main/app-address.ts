import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { nameIn } from './own-names'

/**
 * What answers at an address, as a GET finds it (of `/`, unless a path is asked for):
 * - `page`: a web page (HTML, or a redirect to one), the app to preview
 * - `error-page`: HTML, but an error (an API's "Cannot GET /")
 * - `starting`: HTML that says it isn't up yet (`503`: Nuxt's, until its first build is done)
 * - `not-found`: a plain-text 404 (Hugo's at `/`, for a site under a path; a Go API's)
 * - `slow`: no answer yet (a dev server compiling the page on its first request)
 * - `other`: JSON, text, or not HTTP at all (an API, a debugger)
 * - `socket`: only takes websockets (`426 Upgrade Required`: Bun's debugger, a server's
 *   own socket port), which never shows a page, so it is never the app
 */
export type PageKind =
  | 'page'
  | 'error-page'
  | 'starting'
  | 'slow'
  | 'not-found'
  | 'other'
  | 'socket'

/** An address the dev server printed, or a port it's listening on. */
export interface AddressCandidate {
  url: string
  port: number
  /** Its place among the addresses the server printed; null for a port it never printed */
  printed: number | null
  kind: PageKind | null
  /** When it was first seen */
  since: number
}

/** How long a page that isn't clearly a web page has to wait for a better one to appear. */
export const SETTLE_MS = 2500

const KIND_RANK: Record<PageKind, number> = {
  page: 3,
  slow: 2,
  'error-page': 1,
  starting: 1,
  'not-found': 0,
  other: 0,
  socket: -1,
}

/**
 * The address to preview, or null to keep waiting. A web page the server printed wins at
 * once (the first one it printed), and so does one found by port when it printed nothing.
 * Anything else must have been there for SETTLE_MS, so a web page that starts a moment
 * after its API can still win, and a printed address still coming up isn't passed over for
 * another port: then a web page beats anything else, and a printed address one found by port.
 * A port that only takes websockets is never picked, however long it is alone.
 */
export function pickAddress(
  found: AddressCandidate[],
  now: number,
  printedAny = false,
): AddressCandidate | null {
  const candidates = found.filter((c) => c.kind !== 'socket')
  const order = (a: AddressCandidate, b: AddressCandidate) =>
    (a.printed ?? Number.POSITIVE_INFINITY) - (b.printed ?? Number.POSITIVE_INFINITY) ||
    a.port - b.port
  const [page] = candidates.filter((c) => c.kind === 'page').sort(order)
  if (page && (page.printed !== null || !printedAny)) return page
  if (candidates.length === 0) return null
  if (now - Math.min(...candidates.map((c) => c.since)) < SETTLE_MS) return null
  const score = (c: AddressCandidate) =>
    (c.kind === 'page' ? 100 : 0) + (c.printed !== null ? 10 : 0) + KIND_RANK[c.kind ?? 'slow']
  return [...candidates].sort((a, b) => score(b) - score(a) || order(a, b))[0] ?? null
}

/** Most dev servers are up well within this; past it, the UI offers a way forward. */
export const SLOW_START_MS = 30_000
/** Output this recent keeps the looking frequent: it almost always comes before or with the port. */
export const RECENT_OUTPUT_MS = 10_000
const FIND_INTERVAL_MS = 400
const FIND_INTERVAL_LATER_MS = 1500
const FIND_INTERVAL_QUIET_MS = 20_000

/**
 * How long until a starting server's ports are looked at again; each look runs `ps` and
 * `lsof`. Often while most servers come up. Past SLOW_START_MS, every second or two while
 * something of the server's is listening or it printed in the last RECENT_OUTPUT_MS (`quiet`
 * is how long ago it last did), and otherwise rarely: a script that never opens a port (a
 * build watcher, a prompt waiting for an answer) is looked at for as long as it runs.
 */
export function findInterval(elapsed: number, quiet: number, listening: boolean) {
  if (elapsed <= SLOW_START_MS) return FIND_INTERVAL_MS
  return listening || quiet < RECENT_OUTPUT_MS ? FIND_INTERVAL_LATER_MS : FIND_INTERVAL_QUIET_MS
}

/** How long a GET of `/` gets to answer before the address counts as `slow`. */
const PROBE_TIMEOUT_MS = 4000
/** How long it gets before `late`: a page that's ready answers well within it. */
export const LATE_MS = 50

function get(url: string, host: string, path: string, timeout = PROBE_TIMEOUT_MS) {
  const parsed = new URL(url)
  const request = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  return request({
    host: host.replace(/^\[|\]$/g, ''),
    port: portOf(url),
    path,
    method: 'GET',
    // Dev servers check the Host header (Vite's allowedHosts): the address it printed.
    headers: { host: parsed.host, accept: 'text/html,*/*;q=0.8' },
    // A dev server's own certificate, or one from Herd's or mkcert's authority, which the system
    // may trust and Node.js doesn't. Nothing of the answer is shown: the page itself is loaded by
    // Chromium, which checks the certificate as in any browser.
    rejectUnauthorized: false,
    timeout,
  })
}

/**
 * GETs `/` (or `path`) at `url` from `host` (the loopback address its listener is on) and says
 * what answered. Only the status and headers are read. `late` is called if that takes longer
 * than LATE_MS. After `timeout` without an answer it's `slow`.
 */
export async function probePage(
  url: string,
  host: string,
  path = '/',
  late?: () => void,
  timeout?: number,
): Promise<PageKind> {
  return (await probeAnswer(url, host, path, late, timeout)).kind
}

/** `probePage`, with the status it answered; null when it wasn't HTTP, or nothing came. */
export function probeAnswer(
  url: string,
  host: string,
  path = '/',
  late?: () => void,
  timeout?: number,
): Promise<{ kind: PageKind; status: number | null }> {
  return new Promise((resolve) => {
    let settled = false
    const timer = late && setTimeout(late, LATE_MS)
    let answered: number | null = null
    const done = (kind: PageKind) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.destroy()
      resolve({ kind, status: answered })
    }
    const req = get(url, host, path, timeout)
    req.on('response', (res) => {
      const status = res.statusCode ?? 0
      answered = status
      const type = String(res.headers['content-type'] ?? '').toLowerCase()
      const html = type.includes('text/html') || type.includes('application/xhtml')
      const upgrade = String(res.headers.upgrade ?? '').toLowerCase()
      if (status === 426 || upgrade.includes('websocket')) done('socket')
      else if (status >= 300 && status < 400 && res.headers.location) done('page')
      else if (html) done(status < 400 ? 'page' : status === 503 ? 'starting' : 'error-page')
      else if (status === 404 && type.includes('text/plain')) done('not-found')
      else done('other')
    })
    req.on('timeout', () => done('slow'))
    req.on('error', () => done('other'))
    req.end()
  })
}

/** An API's greeting is a line at most. */
const GREETING_LENGTH = 200

/**
 * Whether the page there is only a few words sent as HTML, without a single tag: what an API says
 * at `/` (Express's `res.send('API is running')`), and hardly ever what somebody builds.
 */
export function onlyWords(url: string, host: string, path = '/'): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (words: boolean) => {
      resolve(words)
      req.destroy()
    }
    const req = get(url, host, path)
    req.on('response', (res) => {
      const html = /^text\/html\b/i.test(res.headers['content-type'] ?? '')
      if (res.statusCode !== 200 || !html) return done(false)
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        text += chunk
        if (text.length > GREETING_LENGTH || text.includes('<')) done(false)
      })
      res.on('end', () => done(/\S/.test(text)))
    })
    req.on('timeout', () => done(false))
    req.on('close', () => done(false))
    req.on('error', () => done(false))
    req.end()
  })
}

/** What `probePage` sends, and where: only an equal key makes one answer good for both. */
export function probeKey(url: string, host: string) {
  const parsed = new URL(url)
  return `${parsed.protocol}//${parsed.host} ${host}`
}

/**
 * The path of `url` when it's where the app lives, so it's worth asking there once `/` turns
 * out to be an error page (Astro with a `base` answers 404 there); null for any other address.
 * Only an address from a dev server's banner (`local`: as "Local" introduces it) counts, and
 * only when its port wasn't printed without a path too: an API prints links to its docs
 * ("Swagger docs at http://localhost:3000/api-docs"), and a docs page picked at once would win
 * over the web app that starts a moment later.
 */
export function ownPath(url: string, printed: string[], local: ReadonlySet<string>) {
  const { pathname, search } = new URL(url)
  if (pathname === '/' || !local.has(url)) return null
  const port = portOf(url)
  const root = printed.some((other) => portOf(other) === port && new URL(other).pathname === '/')
  return root ? null : `${pathname}${search}`
}

/**
 * What comes before the app's own address: Laravel's Vite plugin (`➜  APP_URL:`), DDEV
 * (`Your project can be reached at `). These name the site, not a hot-reload asset server.
 */
const NAMED_APP = /\b(?:APP_URL:?|reached at)\s+(https?:\/\/[^\s'"]+)/
/**
 * Vite's own banner with a name as its host (`➜  Local:`, `➜  Network:`): often the asset
 * server beside the app (Laravel + Vite on :5173), so it only counts until APP_URL arrives.
 */
const NAMED_DEV = /\b(?:Local:?|Network:?)\s+(https?:\/\/[^\s'"]+)/

/** A printed address with a name of its own: `app` is the site, `dev` a tool's banner. */
export type NamedPrint = { url: string; kind: 'app' | 'dev' }

function namedUrl(raw: string | undefined): string | null {
  const found = raw?.replace(/[).,;\]]+$/, '')
  const name = nameIn(found)
  // A number there is this computer's own on the network (Vite's `Network:`), not a name.
  return found && name && !isIP(name) ? new URL(found).toString() : null
}

/**
 * The address with a name of its own that a line of output introduces, and whether that's
 * the app (`APP_URL`, `reached at`) or a dev server's banner (`Local`, `Network`).
 */
export function namedPrint(line: string): NamedPrint | null {
  const app = namedUrl(NAMED_APP.exec(line)?.[1])
  if (app) return { url: app, kind: 'app' }
  const dev = namedUrl(NAMED_DEV.exec(line)?.[1])
  return dev ? { url: dev, kind: 'dev' } : null
}

/** Usual http(s) ports: the site itself, not Vite's hot-reload port beside it. */
function usualPort(url: string) {
  const port = portOf(url)
  return port === 80 || port === 443
}

/**
 * Whether `next` is a better guess at the app than `current`: APP_URL over Vite's Local
 * banner, and the usual port over a high one of the same kind (assets on :5173).
 */
export function betterNamed(current: NamedPrint, next: NamedPrint) {
  const rank = (it: NamedPrint) => (it.kind === 'app' ? 4 : 0) + (usualPort(it.url) ? 2 : 0)
  return rank(next) > rank(current)
}

/** The explicit port, or the protocol's default. */
export function portOf(url: string) {
  const parsed = new URL(url)
  return Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
}
