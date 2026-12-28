import type {
  BeforeSendResponse,
  HeadersReceivedResponse,
  OnBeforeSendHeadersListenerDetails,
  OnHeadersReceivedListenerDetails,
  Session,
} from 'electron'
import { readCapped } from './capped-body'
import { listNames } from './name-answers'
import { isLoopbackAddress, type NameLeads, type NameLookUp, whereLeads } from './own-names'

/**
 * Holds the names the user called their own app (own-names.ts) to this computer, for every
 * request the preview makes to them and not only when Gui asked: a name can lead somewhere else
 * tomorrow (a lapsed domain, DNS rebinding), and its pages must not count as the app then.
 *
 * Before each request the name is looked up anew, and it's refused unless every address is
 * loopback. Then, once an answer comes, before the page sees any of it, the address it really came
 * from is checked too: the browser looks names up for itself, a moment later, and keeps
 * connections open, so it may still go where the name led before. After such an answer nothing
 * goes to the name until that is forgotten (`startOver`). An answer that doesn't say is refused,
 * so the browser's cache is left out: it also holds what Chromium fetched ahead without asking
 * anyone (a server's early hints). Only a web socket has the look-up alone.
 *
 * A page can also come with an address nobody asked for: a signed exchange, which any server may
 * hand out for another's page. Those are refused, as soon as there's a name to hold.
 *
 * It only ever refuses, so it's the same for every project: whose app a name is, each tab knows.
 */

/** How long a look-up is good for: the many requests of one page ask once. */
const LOOK_UP_MS = 1000
/**
 * How long nothing goes to a name that another computer has answered for. It also bounds how often
 * a page, which might bring that about, can make every page connect anew (`startOver`).
 */
export const STRAYED_MS = 5000
/** One that Chromium never offers (RC4 with MD5), so ruling it out changes nothing else */
const UNUSED_CIPHER = 0x0004
/** A script or a source map (`read`), as source-map-worker.ts reads them itself */
const READ_WAIT_MS = 3000
const READ_MAX_BYTES = 32 * 1024 * 1024

/** A page that says itself what its address is, with a signature in place of a request to it */
const SIGNED_EXCHANGE = 'application/signed-exchange'
/** Leaves the browser's cache out, as a hard reload does; `Cache-Control` would tell Next.js more. */
const UNCACHED = { Pragma: 'no-cache' }

/**
 * The address a request's server is at, without a user name or path. Null when Node.js can't read
 * it: Chromium takes some hosts that it doesn't (`a%20b.example`).
 */
function site(url: string) {
  try {
    const { protocol, host, hostname } = new URL(url)
    return { url: `${protocol}//${host}/`, name: hostname }
  } catch {
    return null
  }
}

/** What `session`'s pages would get at `url`, as text; null when it can't be had. */
export async function readThrough(session: Pick<GuardedSession, 'fetch'>, url: string) {
  try {
    const answer = await session.fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(READ_WAIT_MS),
    })
    return answer.ok && answer.body ? await readCapped(answer.body, READ_MAX_BYTES) : null
  } catch {
    return null
  }
}

/** What the guard needs of an answer's headers event (`ip` isn't in Electron's types) */
export interface Answered {
  url: string
  ip?: string | null
  responseHeaders?: Record<string, string[]>
}

type WebRequest = Pick<
  Session['webRequest'],
  'onBeforeRequest' | 'onBeforeSendHeaders' | 'onHeadersReceived'
>

/** The rest of the preview, which the guard shares its session with (index.ts). */
export interface GuardedPages {
  /** Its own listeners: a session has one for each event */
  onPage: (
    details: OnHeadersReceivedListenerDetails,
    callback: (response: HeadersReceivedResponse) => void,
  ) => void
  onSend: {
    urls: string[]
    run: (
      details: OnBeforeSendHeadersListenerDetails,
      callback: (response: BeforeSendResponse) => void,
    ) => void
  }
  /** Ends the pages that mustn't stay; what it returns opens those again that may come back. */
  leave: (which: Leaving) => Promise<() => void>
}

/**
 * Which tabs' pages go at a yes, with their processes: those that show `name`, which came while
 * nobody checked where from, and that of the project the yes is for (`by`), whatever page it is:
 * it may have fetched pages of the name ahead, to open later.
 */
export interface Leaving {
  name?: string
  by?: NameHolder
}

/** An open project's names, those it's about to have included (project-names.ts). */
export interface NameHolder {
  holds(name: string): boolean
}

export interface GuardedSession {
  webRequest: WebRequest
  resolveHost(
    host: string,
    options: { cacheUsage: 'disallowed' },
  ): Promise<{ endpoints: { address: string }[] }>
  clearHostResolverCache(): Promise<void>
  setSSLConfig(config: { disabledCipherSuites?: number[] }): void
  resolveProxy(url: string): Promise<string>
  clearCache(): Promise<void>
  fetch(url: string, init: RequestInit): Promise<Response>
  clearStorageData(options: {
    origin?: string
    storages: ('serviceworkers' | 'cachestorage')[]
  }): Promise<void>
}

export class NameGuard {
  /** Each with when what came from it before is gone (`add`) */
  private readonly names = new Map<string, Promise<void>>()
  private session: GuardedSession | null = null
  private pages: GuardedPages | null = null
  private started: Promise<void> = Promise.resolve()
  private readonly recent = new Map<string, { until: number; leads: Promise<NameLeads> }>()
  private readonly holders = new Set<NameHolder>()
  /** Names another computer has answered for, and until when nothing goes to them */
  private readonly strayed = new Map<string, number>()
  private ruledOut = false

  /** `load` gives every name any project calls its own. */
  constructor(private readonly load: () => Promise<Iterable<string>>) {}

  /** Watches `session`, along with the preview's own `pages`. Before any page loads there. */
  watch(session: GuardedSession, pages: GuardedPages) {
    this.session = session
    this.pages = pages
    this.listen()
    this.started = this.load().then(
      (kept) => {
        for (const name of kept) this.names.set(name, Promise.resolve())
        this.listen()
      },
      (error: unknown) => console.error('[gui] couldn’t read the names of the user’s apps', error),
    )
  }

  /** Settles once the names kept from before are guarded; no tab counts one as its app sooner. */
  ready() {
    return this.started
  }

  /**
   * From now on `name` is held to this computer, and what came from it before goes. `url`: the
   * address the user was asked about, `by` which project's question. Rejects if any of it stays;
   * then the name isn't held either.
   */
  async add(name: string, { url, by }: { url?: string; by?: NameHolder } = {}) {
    const known = this.names.get(name)
    if (known) {
      await Promise.all([known, by && this.pages?.leave({ by })])
      return
    }
    const gone = this.clear(name, url, by)
    this.names.set(name, gone)
    this.listen()
    try {
      await gone
    } catch (error) {
      if (this.names.get(name) === gone) this.names.delete(name)
      this.listen()
      throw error
    }
  }

  /**
   * The pages first, as they could put back what they stored. Then the browser's cache, the
   * connections to wherever the name led, and the service workers of every address, as one could
   * wait at any port of the name; the scripts they stored, at the name's usual addresses and at
   * `url`. What isn't code stays, sign-ins too.
   */
  private async clear(name: string, url = '', by?: NameHolder) {
    const { session, pages } = this
    const comeBack = await pages?.leave({ name, by })
    const origins = new Set([`http://${name}`, `https://${name}`])
    const asked = site(url)
    if (asked) origins.add(asked.url.replace(/\/$/, ''))
    // Its last pages may have had an answer from there; what comes now connects anew.
    this.strayed.delete(name)
    await Promise.all([
      this.startOver(),
      session?.clearCache(),
      session?.clearStorageData({ storages: ['serviceworkers'] }),
      ...[...origins].map((origin) =>
        session?.clearStorageData({ origin, storages: ['cachestorage'] }),
      ),
    ]).finally(comeBack)
  }

  /**
   * From here on requests look their name up and connect anew. Otherwise they'd go on where a name
   * led before, whatever a look-up says now. What's under way goes on, other apps' hot reload too;
   * `closeAllConnections` would break off every page that's still loading, in any window.
   */
  private async startOver() {
    const { session } = this
    if (!session) return
    // After a change of these no open connection is used again (Electron's docs); so change them.
    this.ruledOut = !this.ruledOut
    session.setSSLConfig(this.ruledOut ? { disabledCipherSuites: [UNUSED_CIPHER] } : {})
    await session.clearHostResolverCache()
  }

  has(name: string) {
    return this.names.has(name)
  }

  /** For as long as a project is open: a name it has stays guarded. Ends with what it returns. */
  hold(holder: NameHolder): () => void {
    this.holders.add(holder)
    return () => void this.holders.delete(holder)
  }

  /** The user took these back for one project: those that are no other's are websites again. */
  async release(names: string[]) {
    const kept = new Set(await this.load())
    const held = (name: string) => [...this.holders].some((holder) => holder.holds(name))
    for (const name of names) if (!kept.has(name) && !held(name)) this.names.delete(name)
    this.listen()
  }

  /** Where `url`'s name leads right now (`whereLeads`). By scheme too: each may have its proxy. */
  leads(url: string): Promise<NameLeads> {
    const at = site(url)
    const now = Date.now()
    if (!at || (this.strayed.get(at.name) ?? 0) > now)
      return Promise.resolve({ to: 'elsewhere', address: null })
    const known = this.recent.get(at.url)
    if (known && known.until > now) return known.leads
    for (const [key, { until }] of this.recent) if (until <= now) this.recent.delete(key)
    const leads = this.look(at.url)
    this.recent.set(at.url, { until: now + LOOK_UP_MS, leads })
    return leads
  }

  /**
   * The browser then forgets what it looked up itself, which may be from before (a page can have
   * a name looked up ahead): it goes by a look-up as new as this one, web sockets too.
   */
  private async look(url: string): Promise<NameLeads> {
    const leads = await whereLeads(url, this.lookUp)
    await this.session?.clearHostResolverCache()
    return leads
  }

  private readonly lookUp: NameLookUp = {
    // Not from Chromium's cache: it keeps an answer for as long as the name's owner says.
    addresses: async (name) => {
      const found = await this.session?.resolveHost(name, { cacheUsage: 'disallowed' })
      return found?.endpoints.map(({ address }) => address) ?? []
    },
    proxy: async (url) => (await this.session?.resolveProxy(url)) ?? '',
  }

  /**
   * What a guarded name answers at `url`, as its page would get it: the same look-up, checks and
   * certificates. Null for any other address, a redirect, and what can't be had.
   */
  async read(url: string): Promise<string | null> {
    return this.session && this.guards(url) ? readThrough(this.session, url) : null
  }

  /** `url` is at a guarded name, or can't be read and has one in it. */
  private guards(url: string): boolean {
    const at = site(url)
    if (at) return this.names.has(at.name)
    const host = url.split('/')[2]?.toLowerCase() ?? ''
    return [...this.names.keys()].some((name) => host.includes(name))
  }

  /** Whether a request may go out. One to a name that isn't found fails as it always does. */
  async lets({ url, resourceType }: { url: string; resourceType: string }): Promise<boolean> {
    if (!this.guards(url)) return true
    const { to } = await this.leads(url)
    return to === 'here' || (to === 'nowhere' && resourceType !== 'webSocket')
  }

  /** Whether an answer isn't sure to have come from this computer, or brings an address along. */
  refuses({ url, ip, responseHeaders = {} }: Answered): boolean {
    // Chromium reads a header sent twice as one, so it's looked for anywhere in it.
    const exchange = Object.entries(responseHeaders).some(
      ([header, values]) =>
        header.toLowerCase() === 'content-type' &&
        values.some((value) => value.toLowerCase().includes(SIGNED_EXCHANGE)),
    )
    const away = this.guards(url) && !isLoopbackAddress(ip ?? '')
    if (away && ip) this.stray(site(url)?.name ?? '')
    return exchange || away
  }

  /** Another computer answered for `name`; also to what was sent before, so once for them all. */
  private stray(name: string) {
    const now = Date.now()
    if ((this.strayed.get(name) ?? 0) > now) return
    this.strayed.set(name, now + STRAYED_MS)
    this.startOver().catch((error: unknown) =>
      console.error('[gui] couldn’t forget where a name led', error),
    )
  }

  /**
   * Registered anew as names come and go: the filters are what keeps other requests out of it.
   * Whatever goes wrong in one, its callback is called: a request waits for it for good.
   */
  private listen() {
    const { session, pages } = this
    if (!session || !pages) return
    const { webRequest } = session
    const { onPage, onSend } = pages
    const all = { urls: ['http://*/*', 'https://*/*'] }
    if (this.names.size === 0) {
      webRequest.onBeforeRequest(null)
      webRequest.onBeforeSendHeaders({ urls: onSend.urls }, onSend.run)
      webRequest.onHeadersReceived({ ...all, types: ['mainFrame'] }, onPage)
      return
    }
    const at = (schemes: string[]) =>
      [...this.names.keys()].flatMap((name) => schemes.map((scheme) => `${scheme}://${name}/*`))
    webRequest.onBeforeRequest(
      { urls: at(['http', 'https', 'ws', 'wss']) },
      (details, callback) => {
        this.lets(details).then(
          (yes) => callback({ cancel: !yes }),
          () => callback({ cancel: true }),
        )
      },
    )
    webRequest.onBeforeSendHeaders(
      { urls: [...onSend.urls, ...at(['http', 'https'])] },
      (details, callback) => {
        if (!this.guards(details.url)) return onSend.run(details, callback)
        callback({ requestHeaders: { ...details.requestHeaders, ...UNCACHED } })
      },
    )
    webRequest.onHeadersReceived(all, (details, callback) => {
      if (this.refuses(details)) return callback({ cancel: true })
      if (details.resourceType !== 'mainFrame') return callback({})
      onPage(details, callback)
    })
  }
}

/** The preview's: every project's pages share its session, so one guard holds all their names. */
export const nameGuard = new NameGuard(async () =>
  (await listNames()).filter(({ own }) => own).map(({ name }) => name),
)
