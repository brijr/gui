import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { portOf, probeKey, probePage } from './app-address'

/** Where Next.js looks for its config, in its order: the first there is counts. */
const CONFIGS = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.mts']
/** More than any config has */
const MAX_CONFIG = 100_000
/** Strings, so that the `//` in an address isn't one, and comments */
const STRINGS_AND_COMMENTS =
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\/.*|\/\*[\s\S]*?\*\//g
/** The path written out: `basePath: '/docs'`, or `const basePath = '/docs'` */
const BASE_PATH = /(?<![\w$.])(["']?)basePath\1\s*[:=]\s*(["'`])(\/(?!\/)[\w./~-]*[\w~-])\2/

/**
 * The `basePath` a Next.js app's config writes out, or null. Only read, never run: one that's
 * put together or comes from the environment isn't known.
 */
export async function nextBasePath(folder: string) {
  for (const name of CONFIGS) {
    const config = await readFile(join(folder, name), 'utf8').catch(() => null)
    if (config === null) continue
    const code = config
      .slice(0, MAX_CONFIG)
      .replace(STRINGS_AND_COMMENTS, (part) => (part.startsWith('/') ? ' ' : part))
    return BASE_PATH.exec(code)?.[3] ?? null
  }
  return null
}

/** How often the path is asked: each time gets four seconds, and Next.js may still compile it. */
const TRIES = 4

interface Ask {
  /** The address, as `probeKey` tells them apart */
  at: string
  path: string | null
  busy: boolean
  /** The app would have been shown without its page by now. */
  held: boolean
}

/**
 * A Next.js app with a `basePath` prints its address without it, where it has only a 404. Once
 * that's known, `ask` looks for a page at the path instead. `answered` is called when there is
 * one, or when there's none and `asking` has kept the app waiting for it.
 */
export class NextBasePath {
  private readonly asks = new Map<number, Ask>()

  constructor(
    private readonly folder: string,
    private readonly live: () => boolean,
    private readonly answered: (port: number, page: boolean) => void,
  ) {}

  /** Asks at the path, once for each address. */
  async ask(url: string, host: string) {
    const port = portOf(url)
    const at = probeKey(url, host)
    if (this.asks.get(port)?.at === at) return
    const ask: Ask = { at, path: null, busy: false, held: false }
    this.asks.set(port, ask)
    const current = () => this.live() && this.asks.get(port) === ask
    const path = await nextBasePath(this.folder)
    if (!path || !current()) return
    ask.busy = true
    let page = false
    for (let tries = 0; tries < TRIES && current(); tries++) {
      const kind = await probePage(url, host, path)
      page = kind === 'page'
      if (kind !== 'slow') break
    }
    ask.busy = false
    if (!current()) return
    if (page) ask.path = path
    if (page || ask.held) this.answered(port, page)
  }

  /** Whether the path is still being asked: the 404 isn't shown meanwhile. */
  asking(url: string, host: string) {
    const ask = this.of(url, host)
    if (!ask?.busy) return false
    ask.held = true
    return true
  }

  /** `url`, at the path if that's where the page is */
  at(url: string, host: string) {
    const path = this.of(url, host)?.path
    return path ? new URL(path, url).href : url
  }

  /** The port closed: whatever opens there next is asked anew. */
  forget(port: number) {
    this.asks.delete(port)
  }

  private of(url: string, host: string) {
    const ask = this.asks.get(portOf(url))
    return ask?.at === probeKey(url, host) ? ask : undefined
  }
}
