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
import { certificateAt, certificateIn, type OnVmNetwork, onVmNetwork } from './vm-network'

/**
 * Holds the names the user called their own app (own-names.ts) to this computer, for every
 * request the preview makes to them and not only when Gui asked: a name can lead somewhere else
 * tomorrow (a lapsed domain, DNS rebinding), and its pages must not count as the app then.
 *
 * Before each request the name is looked up anew, and it's refused unless every address is
 * loopback; for one the user said is their app in a virtual machine, unless every address is such a
 * machine's on this computer (vm-network.ts). A name never goes from the one to the other by
 * itself: the yes was to what the card said, and a machine could otherwise lead a name of its own to
 * what listens on this computer.
 *
 * Then, once an answer comes, before the page sees any of it, the address it really came from is
 * checked too: the browser looks names up for itself, a moment later, and keeps connections open,
 * so it may still go where the name led before. After such an answer nothing goes to the name until
 * that is forgotten (`startOver`). An answer that doesn't say is refused, so the browser's cache is
 * left out: it also holds what Chromium fetched ahead without asking anyone (a server's early
 * hints). Only a web socket has the look-up alone.
 *
 * A page can also come with an address nobody asked for: a signed exchange, which any server may
 * hand out for another's page. Those are refused, as soon as there's a name to hold.
 *
 * It only ever refuses, but for the certificate of an app in a virtual machine (`vouches`), so it's
 * the same for every project: whose app a name is, each tab knows.
 */

/** How long a look-up is good for: the many requests of one page ask once. */
const LOOK_UP_MS = 1000
/** How many https addresses, the latest, a certificate is looked for at */
const SECURE_KEPT = 8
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

/** What `look` finds, for as long as a look-up is good. */
function forAMoment<T>(look: (key: string) => Promise<T>) {
  const recent = new Map<string, { until: number; found: Promise<T> }>()
  return (key: string) => {
    const now = Date.now()
    const known = recent.get(key)
    if (known && known.until > now) return known.found
    for (const [old, { until }] of recent) if (until <= now) recent.delete(old)
    const found = look(key)
    recent.set(key, { until: now + LOOK_UP_MS, found })
    return found
  }
}

export class NameGuard {
  /** Each with when what came from it before is gone (`add`), and whether it's in a virtual machine */
  private readonly names = new Map<string, { gone: Promise<void>; vm: boolean }>()
  private session: GuardedSession | null = null
  private pages: GuardedPages | null = null
  private started: Promise<void> = Promise.resolve()
  private readonly recently = forAMoment((url) => this.look(url))
  /** For answers: a look-up asks anew */
  private readonly onVmNetwork: (address: string) => Promise<OnVmNetwork>
  /** The https addresses at such names that a request went to, the latest first */
  private secure: string[] = []
  private readonly holders = new Set<NameHolder>()
  /** Names another computer has answered for, and until when nothing goes to them */
  private readonly strayed = new Map<string, number>()
  private ruledOut = false

  /** `load` gives every name any project calls its own, and whether it's in a virtual machine. */
  constructor(
    private readonly load: () => Promise<Iterable<{ name: string; vm: boolean }>>,
    private readonly machines = { onVmNetwork: (ip: string) => onVmNetwork(ip), certificateAt },
  ) {
    this.onVmNetwork = forAMoment(machines.onVmNetwork)
  }

  /** Watches `session`, along with the preview's own `pages`. Before any page loads there. */
  watch(session: GuardedSession, pages: GuardedPages) {
    this.session = session
    this.pages = pages
    this.listen()
    this.started = this.load().then(
      (kept) => {
        for (const { name, vm } of kept) this.names.set(name, { gone: Promise.resolve(), vm })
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
   * From now on `name` is held to this computer, or to its virtual machines (`vm`), and what came
   * from it before goes. `url`: the address the user was asked about, `by` which project's question.
   * Rejects if any of it stays; then the name isn't held either.
   */
  async add(
    name: string,
    { url, by, vm = false }: { url?: string; by?: NameHolder; vm?: boolean } = {},
  ) {
    const known = this.names.get(name)
    if (known) {
      await Promise.all([known.gone, by && this.pages?.leave({ by })])
      return
    }
    const gone = this.clear(name, url, by)
    this.names.set(name, { gone, vm })
    this.listen()
    try {
      await gone
    } catch (error) {
      if (this.names.get(name)?.gone === gone) this.names.delete(name)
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
    const kept = new Set([...(await this.load())].map(({ name }) => name))
    const held = (name: string) => [...this.holders].some((holder) => holder.holds(name))
    for (const name of names) if (!kept.has(name) && !held(name)) this.names.delete(name)
    this.listen()
  }

  /**
   * Where `url`'s name leads right now (`whereLeads`). By scheme too: each may have its proxy.
   * `moved` for a name held to this computer that leads to a virtual machine, or the reverse.
   */
  async leads(url: string): Promise<NameLeads> {
    const at = site(url)
    if (!at || (this.strayed.get(at.name) ?? 0) > Date.now())
      return { to: 'elsewhere', address: null }
    const leads = await this.recently(at.url)
    const held = this.names.get(at.name)
    const moved = held && leads.to === 'here' && held.vm !== (leads.vm === true)
    return moved ? { to: 'moved', address: null } : leads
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
    vm: (address) => this.machines.onVmNetwork(address),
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
    const at = site(url)
    if (to === 'here' && at && /^(https|wss):/.test(at.url) && this.names.get(at.name)?.vm)
      this.secure = [at.url, ...this.secure.filter((it) => it !== at.url)].slice(0, SECURE_KEPT)
    return to === 'here' || (to === 'nowhere' && resourceType !== 'webSocket')
  }

  /**
   * Whether a certificate the system doesn't trust (`pem`) is the one the user's app at `name`
   * really has: only in a virtual machine, and only if the machine itself, asked directly over the
   * network inside this computer, shows the very same. Whoever else sends it can't use it, as they
   * don't have its key.
   */
  async vouches(name: string, pem: string): Promise<boolean> {
    const certificate = this.names.get(name)?.vm ? certificateIn(pem) : null
    if (certificate === null) return false
    // A page can have a connection made ahead, which no request says the port of: the usual one too.
    const asked = this.secure.filter((it) => site(it)?.name === name)
    for (const url of new Set([...asked, `https://${name}/`])) {
      const leads = await this.leads(url)
      if (leads.to !== 'here') continue
      const port = Number(new URL(url).port) || 443
      if ((await this.machines.certificateAt(leads.address, port, name)) === certificate)
        return true
    }
    return false
  }

  /** Where answers for a guarded name may come from, as it was approved: `ip` is one such. */
  private async mayAnswer(url: string, ip: string): Promise<boolean> {
    return this.names.get(site(url)?.name ?? '')?.vm
      ? (await this.onVmNetwork(ip)) === true
      : isLoopbackAddress(ip)
  }

  /** Whether an answer isn't sure to have come from this computer, or brings an address along. */
  async refuses({ url, ip, responseHeaders = {} }: Answered): Promise<boolean> {
    // Chromium reads a header sent twice as one, so it's looked for anywhere in it.
    const exchange = Object.entries(responseHeaders).some(
      ([header, values]) =>
        header.toLowerCase() === 'content-type' &&
        values.some((value) => value.toLowerCase().includes(SIGNED_EXCHANGE)),
    )
    const away = this.guards(url) && !(await this.mayAnswer(url, ip ?? ''))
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
      this.refuses(details).then(
        (no) => {
          if (no) return callback({ cancel: true })
          if (details.resourceType !== 'mainFrame') return callback({})
          onPage(details, callback)
        },
        () => callback({ cancel: true }),
      )
    })
  }
}

/** The preview's: every project's pages share its session, so one guard holds all their names. */
export const nameGuard = new NameGuard(async () => (await listNames()).filter(({ own }) => own))
