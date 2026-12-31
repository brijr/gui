import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { certificate } from '../e2e/helpers/named-site'
import type { NameHolder } from '../src/main/name-guard'
import { ANSWER_AFTER_MS, type NameQuestion } from '../src/shared/types'

// An address such as https://myapp.test, which a proxy on this computer serves, is the user's own
// app only once they said so, for exactly that name, in that project, while it leads here. Names
// are looked up in `leads` below, never for real.

let userData = ''
mock.module('electron', () => ({ app: { getPath: () => userData } }))

const { isLoopbackAddress, isOwnName, nameIn, nameRefusal, whereLeads } = await import(
  '../src/main/own-names'
)
const { keepAnswer, listNames, nameAnswers, openAt, takeBack } = await import(
  '../src/main/name-answers'
)
const { NameGuard, STRAYED_MS } = await import('../src/main/name-guard')
const { ProjectNames } = await import('../src/main/project-names')
const { isAllowedAppUrl, parseRemotePreviewUrl } = await import('../src/main/remote-url')
const { saveStartCommand, validateStartCommand, validateStartCommandUrl } = await import(
  '../src/main/start-commands'
)
const { certificateIn } = await import('../src/main/vm-network')
const { PageTools } = await import('../src/main/preview-tools')
const { isAllowedCaptureNavigation } = await import('../src/main/board-capture-renderer')
const { startupFailure } = await import('../src/main/startup')

const dirs: string[] = []
const scratch = () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gui-own-names-'))
  dirs.push(dir)
  return dir
}

/** Where each name leads, as the preview's own look-up would say. */
let leads: Record<string, string[]> = {}
/** By name, or by scheme and name */
let proxies: Record<string, string> = {}
/** The networks inside this computer that virtual machines are on, by how their addresses begin */
let machines: string[] = []
/** This computer's own addresses, on those networks and others */
const OWN = ['127.0.0.1', '::1', '192.168.64.1', 'fd07:b51a:cc66::1', '192.168.1.5', 'fe80::5']
/** The certificate a machine shows at `address:port`, as text; `certificateIn` reads it */
let certificates: Record<string, string> = {}

beforeEach(() => {
  userData = scratch()
  leads = { 'myapp.test': ['127.0.0.1'], 'other.test': ['127.0.0.1', '::1'] }
  proxies = {}
  machines = ['192.168.64.', 'fd07:b51a:']
  certificates = {}
})
afterEach(() => {
  setSystemTime()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const lookUp = {
  addresses: async (name: string) => {
    const found = leads[name]
    if (!found) throw new Error('net::ERR_NAME_NOT_RESOLVED')
    return found
  },
  proxy: async (url: string) => {
    const { protocol, hostname } = new URL(url)
    return proxies[`${protocol}//${hostname}`] ?? proxies[hostname] ?? 'DIRECT'
  },
  vm: async (address: string) =>
    OWN.includes(address) ? 'itself' : machines.some((network) => address.startsWith(network)),
}

type Headers = Record<string, string>
type Details = {
  url: string
  resourceType: string
  ip?: string
  webContentsId?: number
  requestHeaders?: Headers
  responseHeaders?: Record<string, string[]>
}
type Answer = { cancel?: boolean; requestHeaders?: Headers }
type Before = (details: Details, callback: (answer: Answer) => void) => void

/** The preview's session, as far as the guard uses it; requests go through what it registered. */
function fakeSession() {
  let before: { urls: string[]; run: Before } | null = null
  let sending: { urls: string[]; run: Before } | null = null
  let headers: { types?: string[]; run: Before } | null = null
  const cleared: string[] = []
  const looked: string[] = []
  /** What Chromium keeps of its look-ups, for as long as the name's owner says: here for good */
  const remembered = new Map<string, string[]>()
  let tls = '{}'
  const session = {
    webRequest: {
      onBeforeRequest: (filter: unknown, run?: Before) => {
        before = run ? { urls: (filter as { urls: string[] }).urls, run } : null
      },
      onBeforeSendHeaders: (filter: unknown, run?: Before) => {
        sending = run ? { urls: (filter as { urls: string[] }).urls, run } : null
      },
      onHeadersReceived: (filter: unknown, run?: Before) => {
        headers = run ? { ...(filter as { types?: string[] }), run } : null
      },
    },
    resolveHost: async (name: string, options?: { cacheUsage?: string }) => {
      looked.push(name)
      // A look-up past what it remembers leaves that as it is.
      const past = options?.cacheUsage === 'disallowed'
      const addresses = (past ? undefined : remembered.get(name)) ?? (await lookUp.addresses(name))
      if (!past) remembered.set(name, addresses)
      return { endpoints: addresses.map((address) => ({ address })) }
    },
    clearHostResolverCache: async () => {
      remembered.clear()
      cleared.push('look-ups')
    },
    // As in Chromium, only another setting than before has every page connect anew.
    setSSLConfig: (config: object) => {
      if (JSON.stringify(config) !== tls) cleared.push('connections')
      tls = JSON.stringify(config)
    },
    resolveProxy: lookUp.proxy,
    clearCache: async () => void cleared.push('cache'),
    clearStorageData: async ({ origin, storages }: { origin?: string; storages: string[] }) =>
      void cleared.push(...storages.map((storage) => (origin ? `${storage} ${origin}` : storage))),
    fetch: async () => new Response('code'),
  }
  // As Chromium matches them: it reads hosts that Node.js doesn't.
  const matches = (urls: string[], url: string) =>
    urls.some((pattern) => {
      const [scheme, rest] = pattern.split('://')
      const [, at, authority = ''] = /^(\w+):\/\/([^/]*)/.exec(url) ?? []
      return at === scheme && rest === `${authority.replace(/^.*@|:\d+$/g, '')}/*`
    })
  const called = (run: Before, details: Details) =>
    new Promise<Answer>((resolve) => run(details, resolve))
  /** The headers a request to `url` goes out with */
  const sent = async (url: string): Promise<Headers> => {
    const requestHeaders = { Accept: '*/*' }
    if (!sending || !matches(sending.urls, url)) return requestHeaders
    const answer = await called(sending.run, { url, resourceType: 'script', requestHeaders })
    return answer.requestHeaders ?? {}
  }
  return {
    session: session as never,
    /** Where a request goes that Chromium has looked the name up for, as it does for each */
    goesTo: async (name: string) => (await session.resolveHost(name)).endpoints[0]?.address,
    cleared,
    looked,
    sent,
    /** Whether a request may go out, and then whether an answer from `ip` gets to the page */
    request: async (url: string, ip?: string, resourceType = 'mainFrame', type = 'text/html') => {
      const run = before && matches(before.urls, url) ? before.run : null
      if (run && (await called(run, { url, resourceType })).cancel) return 'not sent'
      if (resourceType === 'webSocket' || !headers) return 'opened'
      if (headers.types && !headers.types.includes(resourceType)) return 'opened'
      const responseHeaders = { 'Content-Type': [type] }
      const details = { url, resourceType, ip, webContentsId: 1, responseHeaders }
      return (await called(headers.run, details)).cancel ? 'dropped' : 'opened'
    },
  }
}

function guarded(kept: string[] = [], { vm = false } = {}) {
  const fake = fakeSession()
  const pages: string[] = []
  /** What else the preview has a listener for */
  const others: string[] = []
  let known = kept
  /** Which project's own page goes, whatever it is */
  const asking: (NameHolder | undefined)[] = []
  let leave = async () => {}
  /** Where each certificate was asked for */
  const shown: string[] = []
  const guard = new NameGuard(async () => known.map((name) => ({ name, vm })), {
    onVmNetwork: lookUp.vm,
    certificateAt: async (address, port, name) => {
      shown.push(`${name} at ${address}:${port}`)
      return certificateIn(certificates[`${address}:${port}`] ?? '')
    },
  })
  guard.watch(fake.session, {
    onPage: ({ url }, callback) => {
      pages.push(url)
      callback({})
    },
    onSend: {
      urls: ['http://127.0.0.1/*'],
      run: ({ url, requestHeaders }, callback) => {
        others.push(url)
        callback({ requestHeaders })
      },
    },
    leave: async ({ name, by }) => {
      asking.push(by)
      await leave()
      fake.cleared.push(`pages at ${name}`)
      return () => void fake.cleared.push('and back')
    },
  })
  return {
    guard,
    pages,
    others,
    asking,
    shown,
    ...fake,
    keep: (names: string[]) => (known = names),
    leaving: (how: () => Promise<void>) => (leave = how),
  }
}

/** One opening of a project, with the card it shows and what's asked of the rest of Gui. */
async function opened(root: string, guard = guarded().guard, { shows = true } = {}) {
  const cards: (NameQuestion | null)[] = []
  const clock = { at: 1_000_000 }
  await guard.ready()
  const names: Awaited<ReturnType<typeof ProjectNames.open>> = await ProjectNames.open(root, {
    guard,
    show: (question) => {
      cards.push(question)
      if (question && shows) names.shown(question.id)
    },
    now: () => clock.at,
  })
  const card = () => cards.at(-1) ?? null
  return {
    names,
    cards,
    card,
    clock,
    /** The user's answer to the card on screen, once they have seen it */
    answer: (own: boolean) => {
      clock.at += ANSWER_AFTER_MS
      return names.answer(card()?.id ?? '', card()?.name ?? '', own)
    },
  }
}

/** Lets a question that was asked come up: the look-up before it is done by then. */
const settled = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)))

describe('which addresses Gui can ask about', () => {
  test('a name of its own, over http or https, on any port', () => {
    expect(nameIn('https://myapp.test')).toBe('myapp.test')
    expect(nameIn('http://MyApp.Test:8080/admin?x=1')).toBe('myapp.test')
    expect(nameIn('https://my-app.ddev.site')).toBe('my-app.ddev.site')
    expect(nameIn('https://shop.myapp.test')).toBe('shop.myapp.test')
    expect(nameIn('http://devbox/')).toBe('devbox')
    // A virtual machine often has only a number.
    expect(nameIn('http://192.168.64.3:3000/admin')).toBe('192.168.64.3')
    // As the browser sends it: a look-alike letter shows as what it is.
    expect(nameIn('https://m\u0443app.test')).toMatch(/^xn--/)
  })

  test("never this computer's own, a number, a user name, another scheme or a trick", () => {
    for (const url of [
      'http://localhost:3000',
      'http://a.localhost:3000',
      'http://127.0.0.1:3000',
      'http://127.0.0.2',
      // Tailscale's, a public one, and one a computer gives itself: no virtual machine's.
      'http://100.64.0.10:3000',
      'http://8.8.8.8',
      'http://169.254.1.5',
      'http://198.18.0.5',
      'http://0x7f000002',
      'http://[::1]:3000',
      'http://[fd00::1]',
      'https://user@myapp.test',
      'https://myapp.test.',
      'https://*.test',
      'https://my%20app.test',
      'ftp://myapp.test',
      'file:///myapp.test',
      'myapp.test',
      '',
      null,
      undefined,
    ])
      expect(nameIn(url)).toBeNull()
  })
})

describe('where a name leads', () => {
  test('here only if every address is this computer’s own', async () => {
    const at = (name: string) => whereLeads(`https://${name}`, lookUp)
    expect(await at('myapp.test')).toEqual({ to: 'here', address: '127.0.0.1' })
    expect(await at('other.test')).toEqual({ to: 'here', address: '127.0.0.1' })
    leads = {
      'six.test': ['::1'],
      // One of two is enough to be led away.
      'both.test': ['127.0.0.1', '203.0.113.9'],
      'outside.test': ['203.0.113.9'],
      'any.test': ['0.0.0.0'],
      'mapped.test': ['::ffff:203.0.113.9'],
    }
    expect(await at('six.test')).toEqual({ to: 'here', address: '::1' })
    for (const name of ['both.test', 'outside.test', 'any.test', 'mapped.test'])
      expect((await at(name)).to).toBe('elsewhere')
    expect((await at('nothing.test')).to).toBe('nowhere')
  })

  test('not when a proxy would look the name up itself', async () => {
    proxies = { 'myapp.test': 'PROXY proxy.corp:8080; DIRECT' }
    expect(await whereLeads('https://myapp.test', lookUp)).toEqual({ to: 'proxy', address: null })
  })

  test('loopback addresses, in brackets or not', () => {
    for (const ip of ['127.0.0.1', '127.9.9.9', '::1', '[::1]'])
      expect(isLoopbackAddress(ip)).toBe(true)
    for (const ip of ['0.0.0.0', '10.0.0.1', '::', 'localhost', '', '128.0.0.1'])
      expect(isLoopbackAddress(ip)).toBe(false)
  })

  test('why one can’t be the app is said in plain words', () => {
    const url = 'https://myapp.test/admin'
    expect(nameRefusal(url, { to: 'here' })).toBe('')
    for (const to of ['elsewhere', 'network', 'blocked', 'moved', 'proxy', 'nowhere'] as const) {
      const said = nameRefusal(url, { to })
      expect(said).toContain('myapp.test')
      expect(said).toContain('address')
      expect(said).not.toMatch(/loopback|DNS|resolve/i)
    }
  })
})

describe('what the user said is kept for one project', () => {
  test('and counts in no other', async () => {
    const [first, second] = [scratch(), scratch()]
    await keepAnswer(first, 'myapp.test', 'own')
    await keepAnswer(first, 'docs.test', 'website')
    expect([...(await nameAnswers(first))]).toEqual([
      ['myapp.test', 'own'],
      ['docs.test', 'website'],
    ])
    expect((await nameAnswers(second)).size).toBe(0)
    expect(await listNames()).toEqual([
      { root: first, name: 'myapp.test', own: true, vm: false },
      { root: first, name: 'docs.test', own: false, vm: false },
    ])
  })

  test('taken back, for one name or with the trust in the project', async () => {
    const root = scratch()
    await keepAnswer(root, 'myapp.test', 'own')
    await keepAnswer(root, 'other.test', 'own')
    await keepAnswer(root, 'myapp.test', null)
    expect([...(await nameAnswers(root)).keys()]).toEqual(['other.test'])
    expect(await takeBack(root)).toEqual({ roots: [root], names: ['other.test'] })
    expect(await listNames()).toEqual([])
  })

  // Making a link takes a right on Windows that not every user has.
  test.skipIf(process.platform === 'win32')(
    'taken back where the project is listed, though its folder was moved and linked back',
    async () => {
      const at = scratch()
      const [old, moved] = [join(at, 'shop'), join(at, 'work-shop')]
      mkdirSync(old)
      await keepAnswer(old, 'myapp.test', 'own')
      renameSync(old, moved)
      symlinkSync(moved, old)
      await keepAnswer(old, 'other.test', 'own')
      expect(await takeBack(old, 'myapp.test')).toEqual({
        roots: [old, moved],
        names: ['myapp.test'],
      })
      expect(await listNames()).toEqual([{ root: moved, name: 'other.test', own: true, vm: false }])
      // Another project put there later starts with nothing.
      rmSync(old)
      mkdirSync(old)
      expect((await nameAnswers(old)).size).toBe(0)
    },
  )

  test('and in the tabs that have it open, by that path or the one before', async () => {
    const at = scratch()
    const [old, moved] = [join(at, 'shop'), join(at, 'work-shop')]
    mkdirSync(old)
    const tabs = [old, moved, scratch(), null].map((projectRoot) => ({ projectRoot }))
    renameSync(old, moved)
    // A junction, which anyone may make on Windows.
    symlinkSync(moved, old, 'junction')
    // Listed at its real path, as the user answered after it was moved.
    await keepAnswer(old, 'myapp.test', 'own')
    const [listed] = await listNames()
    expect(listed?.root).toBe(moved)
    const { roots } = await takeBack(moved)
    expect(await openAt(roots, tabs)).toEqual(tabs.slice(0, 2))
    // One that goes on to another project meanwhile isn't touched.
    const [tab] = tabs
    const found = openAt(roots, tab ? [tab] : [])
    if (tab) tab.projectRoot = at
    expect(await found).toEqual([])
  })

  test('a file in the project says nothing', async () => {
    const root = scratch()
    const saying = JSON.stringify({ [root]: { 'myapp.test': 'own' } })
    mkdirSync(join(root, '.claude'))
    writeFileSync(join(root, 'own-names.json'), saying)
    writeFileSync(join(root, '.claude', 'launch.json'), saying)
    writeFileSync(join(root, '.env'), 'APP_URL=https://myapp.test')
    const { names } = await opened(root)
    expect(names.own('https://myapp.test')).toBe(false)
  })

  test('anything else in Gui’s own file is ignored', async () => {
    const root = scratch()
    writeFileSync(
      join(userData, 'own-names.json'),
      JSON.stringify({ [root]: { 'myapp.test': 'yes' }, other: ['myapp.test'] }),
    )
    expect((await nameAnswers(root)).size).toBe(0)
  })
})

describe('an address the user typed as where their app runs', () => {
  test('is a yes to exactly that name, for what it leads to, without a question', async () => {
    const root = scratch()
    const { guard } = guarded()
    const { names, cards } = await opened(root, guard)
    for (const [address, vm] of [
      ['https://myapp.test/admin', false],
      ['https://vm.test/', true],
      ['http://192.168.64.3:3000/', true],
    ] as const) {
      if (vm) leads['vm.test'] = ['192.168.64.3']
      expect(await names.enter(address)).toBe('own')
      expect(names.own(address)).toBe(true)
      expect(await names.ask(address, 'start')).toBe('own')
      expect((await listNames()).at(-1)).toMatchObject({ root, own: true, vm })
    }
    expect(cards).toEqual([])
    for (const url of ['https://admin.myapp.test/', 'https://other.test/', 'http://192.168.64.4/'])
      expect(names.own(url)).toBe(false)
    const other = await opened(scratch(), guard)
    expect(other.names.own('https://myapp.test')).toBe(false)
  })

  test('counts for nothing if it leads elsewhere, or does by the time it’s kept', async () => {
    const root = scratch()
    const { guard } = guarded()
    const { names } = await opened(root, guard)
    leads['away.test'] = ['203.0.113.9']
    leads['nas.test'] = ['192.168.1.20']
    proxies['proxied.test'] = 'PROXY proxy.test:8080'
    leads['proxied.test'] = ['127.0.0.1']
    for (const name of ['away.test', 'nas.test', 'proxied.test', 'gone.test'])
      expect(await names.enter(`https://${name}/`)).toEqual({ refused: expect.any(String) })
    // Taken as a machine's, then it leads to this computer itself: held to what it was.
    leads['vm.test'] = ['192.168.64.3']
    expect(await names.enter('https://vm.test/')).toBe('own')
    setSystemTime(Date.now() + 5_000)
    leads['vm.test'] = ['127.0.0.1']
    expect((await guard.leads('https://vm.test/')).to).toBe('moved')
    expect(await listNames()).toEqual([{ root, name: 'vm.test', own: true, vm: true }])
    for (const name of ['away.test', 'nas.test', 'proxied.test', 'gone.test'])
      expect(guard.has(name)).toBe(false)
    // This computer's own has no name to say anything of.
    expect(await names.enter('http://localhost:3000/')).toBeNull()
  })

  test('takes the place of a no said before, and of nothing once the project is closed', async () => {
    const root = scratch()
    const { names, answer } = await opened(root)
    const asked = names.ask('https://myapp.test', 'typed')
    await settled()
    await answer(false)
    expect(await asked).toBe('website')
    expect(await names.enter('https://myapp.test/')).toBe('own')
    names.close()
    expect(await names.enter('https://other.test/')).toBeNull()
    expect(await listNames()).toEqual([{ root, name: 'myapp.test', own: true, vm: false }])
  })
})

describe('the question', () => {
  test('a yes makes exactly that name the app, by http and https, and is asked once', async () => {
    const root = scratch()
    const { guard, cleared, asking } = guarded()
    const { names, card, answer } = await opened(root, guard)
    const asked = names.ask('https://myapp.test/admin', 'start')
    await settled()
    expect(card()).toMatchObject({
      name: 'myapp.test',
      url: 'https://myapp.test/admin',
      no: 'website',
    })
    expect(names.own('https://myapp.test')).toBe(false)

    await answer(true)
    expect(await asked).toBe('own')
    expect(card()).toBeNull()
    // What was there before the yes is gone, as it may have come from anywhere: the pages first,
    // which could put back what they stored, and come back last.
    expect(asking).toEqual([names])
    const first = cleared.indexOf('pages at myapp.test')
    expect(cleared.slice(0, first)).not.toContain('cache')
    expect(cleared.at(-1)).toBe('and back')
    expect(cleared.slice(first + 1, -1).sort()).toEqual([
      'cache',
      'cachestorage http://myapp.test',
      'cachestorage https://myapp.test',
      'connections',
      'look-ups',
      'serviceworkers',
    ])

    for (const url of ['https://myapp.test/', 'http://myapp.test/', 'https://myapp.test:5173/x'])
      expect(names.own(url)).toBe(true)
    for (const url of [
      'https://admin.myapp.test/',
      'https://test/',
      'https://notmyapp.test/',
      'https://myapp.test.evil.com/',
      'https://other.test/',
      'https://x@myapp.test/',
    ])
      expect(names.own(url)).toBe(false)
    expect(await names.ask('http://myapp.test', 'typed')).toBe('own')

    // The next opening knows; another project doesn't.
    expect((await opened(root, guard)).names.own('https://myapp.test')).toBe(true)
    const other = await opened(scratch(), guard)
    expect(other.names.own('https://myapp.test')).toBe(false)
    expect(other.names.said('https://myapp.test')).toBeNull()
  })

  test('a no makes it a website, and is remembered too', async () => {
    const root = scratch()
    const { names, answer } = await opened(root)
    const asked = names.ask('https://myapp.test', 'typed')
    await settled()
    await answer(false)
    expect(await asked).toBe('website')
    expect(names.own('https://myapp.test')).toBe(false)
    const again = await opened(root)
    expect(await again.names.ask('https://myapp.test', 'typed')).toBe('website')
    expect(again.cards).toEqual([])
  })

  test('only an answer to the question on screen counts', async () => {
    const { names, card, clock } = await opened(scratch())
    await names.answer('', 'myapp.test', true)
    void names.ask('https://myapp.test', 'typed')
    await settled()
    const first = card()?.id ?? ''
    void names.ask('https://other.test', 'typed')
    await settled()
    expect(card()?.name).toBe('other.test')
    clock.at += 60_000
    // Meant for the card before it, a guess, and one that names another address than it asks about.
    await names.answer(first, 'myapp.test', true)
    await names.answer(first, 'other.test', true)
    await names.answer('guess', 'other.test', true)
    await names.answer(card()?.id ?? '', 'myapp.test', true)
    expect(names.list()).toEqual([])
    expect(card()?.name).toBe('other.test')
  })

  test('a click or key from before it was there is no answer, a yes or a no', async () => {
    const { names, card, clock } = await opened(scratch())
    const says = (own: boolean) => names.answer(card()?.id ?? '', card()?.name ?? '', own)
    const asked = names.ask('https://myapp.test', 'start')
    await settled()
    for (const wait of [0, 100, ANSWER_AFTER_MS - 101]) {
      clock.at += wait
      await says(true)
      await says(false)
    }
    expect(names.said('https://myapp.test')).toBeNull()
    // Its window comes forward, or a sheet over it goes: it's new to the user again, and the card
    // hears of it, which keeps this time too.
    const before = card()
    names.shown()
    expect(card()).toEqual({ ...before, seen: 1 } as NameQuestion)
    clock.at += ANSWER_AFTER_MS - 1
    await says(true)
    expect(names.said('https://myapp.test')).toBeNull()
    clock.at += 1
    await says(true)
    expect(await asked).toBe('own')
  })

  test('nor is one before the window has drawn it, however long that takes', async () => {
    const { names, card, clock } = await opened(scratch(), undefined, { shows: false })
    const asked = names.ask('https://myapp.test', 'start')
    await settled()
    clock.at += 60_000
    // The window comes forward, still without it, and says so of another question.
    names.shown()
    names.shown('another')
    const says = () => names.answer(card()?.id ?? '', 'myapp.test', true)
    await says()
    names.shown(card()?.id)
    await says()
    expect(names.own('https://myapp.test')).toBe(false)
    clock.at += ANSWER_AFTER_MS
    await says()
    expect(await asked).toBe('own')
  })

  test('only an address the user types takes its place; any other comes after it', async () => {
    const { names, card, cards, answer } = await opened(scratch())
    void names.ask('https://myapp.test', 'typed')
    await settled()
    // `gui --url`, a start command an agent set, and what an agent outside Gui hands over.
    const [start, given] = [
      names.ask('https://other.test', 'start'),
      names.ask('https://myapp.test/admin', 'given'),
    ]
    expect(await names.ask('https://other.test', 'printed')).toBeNull()
    await settled()
    expect(cards.map((shown) => shown?.name)).toEqual(['myapp.test'])
    await answer(true)
    // Asked about already.
    expect(await given).toBe('own')
    await settled()
    expect(card()?.name).toBe('other.test')
    // A second click right after the first is no answer to it.
    await names.answer(card()?.id ?? '', 'other.test', true)
    expect(names.said('https://other.test')).toBeNull()
    await answer(false)
    expect(await start).toBe('website')
  })

  test('one that waits isn’t asked once nobody wants it, or its name leads elsewhere', async () => {
    setSystemTime(new Date(Date.UTC(2026, 0, 1)))
    const { names, card, answer } = await opened(scratch())
    void names.ask('https://myapp.test', 'typed')
    await settled()
    const dropped = names.ask('https://other.test', 'start')
    const moved = names.ask('https://other.test', 'given')
    await settled()
    names.end('start')
    leads['other.test'] = ['203.0.113.9']
    setSystemTime(new Date(Date.now() + 2000))
    await answer(false)
    expect(await dropped).toBeNull()
    expect(await moved).toEqual({ refused: expect.stringContaining('leads somewhere else') })
    expect(card()).toBeNull()
  })

  test('a yes isn’t taken while what was there before is still there', async () => {
    const root = scratch()
    const { guard, cleared, request, leaving } = guarded()
    const { names, card, answer } = await opened(root, guard)
    const asked = names.ask('https://myapp.test', 'start')
    await settled()
    leaving(async () => {
      throw new Error('its process goes on')
    })
    await expect(answer(true)).rejects.toThrow('its process goes on')
    expect(names.own('https://myapp.test')).toBe(false)
    expect(await listNames()).toEqual([])
    expect(card()?.name).toBe('myapp.test')
    // Nobody's app yet, so it's a website as before.
    expect(await request('https://myapp.test/', '203.0.113.9')).toBe('opened')
    // The next click does all of it again.
    leaving(async () => {})
    await answer(true)
    expect(await asked).toBe('own')
    expect(cleared).toContain('cache')
  })

  test('after a yes the app opens at once, though its name led elsewhere until just now', async () => {
    const { guard, request, leaving } = guarded()
    const { names, answer } = await opened(scratch(), guard)
    const asked = names.ask('https://myapp.test', 'typed')
    await settled()
    // The website there before is still at it while its page goes.
    leaving(async () => {
      await settled()
      expect(await request('https://myapp.test/news', '203.0.113.9', 'xhr')).toBe('dropped')
    })
    await answer(true)
    expect(await asked).toBe('own')
    expect(await request('https://myapp.test/', '127.0.0.1')).toBe('opened')
  })

  test('isn’t asked about a name that leads elsewhere', async () => {
    leads['myapp.test'] = ['203.0.113.9']
    const { names, cards } = await opened(scratch())
    expect(await names.ask('https://myapp.test', 'start')).toEqual({
      refused: expect.stringContaining('leads somewhere else'),
    })
    expect(cards).toEqual([])
  })

  test('a yes counts for nothing if the name moved while it was on screen', async () => {
    setSystemTime(new Date(Date.UTC(2026, 0, 1)))
    const root = scratch()
    const { names, answer } = await opened(root)
    const asked = names.ask('https://myapp.test', 'start')
    await settled()
    leads['myapp.test'] = ['203.0.113.9']
    setSystemTime(new Date(Date.now() + 2000))
    await answer(true)
    expect(await asked).toEqual({ refused: expect.stringContaining('leads somewhere else') })
    expect(names.own('https://myapp.test')).toBe(false)
    expect((await nameAnswers(root)).size).toBe(0)
  })

  test('what a command prints doesn’t take the place of another question', async () => {
    const { names, card } = await opened(scratch())
    void names.ask('https://myapp.test', 'start')
    await settled()
    expect(await names.ask('https://other.test', 'printed')).toBeNull()
    expect(card()?.name).toBe('myapp.test')
  })

  test('goes with what it was asked for, also while the name is still looked up', async () => {
    const { names, card, cards } = await opened(scratch())
    const shown = names.ask('https://myapp.test', 'printed')
    await settled()
    names.end('typed')
    expect(card()?.name).toBe('myapp.test')
    names.end('printed')
    expect(await shown).toBeNull()
    expect(card()).toBeNull()
    const early = names.ask('https://myapp.test', 'typed')
    names.end('typed')
    expect(await early).toBeNull()
    expect(cards).toHaveLength(2)
  })

  test('closing the project ends it, and its names', async () => {
    const root = scratch()
    await keepAnswer(root, 'other.test', 'own')
    const { names, card, clock } = await opened(root)
    expect(names.own('https://other.test')).toBe(true)
    const asked = names.ask('https://myapp.test', 'typed')
    await settled()
    const id = card()?.id ?? ''
    names.close()
    expect(await asked).toBeNull()
    clock.at += ANSWER_AFTER_MS
    await names.answer(id, 'myapp.test', true)
    expect(names.own('https://myapp.test')).toBe(false)
    expect(names.own('https://other.test')).toBe(false)
  })

  test('a name kept from before is held to this computer before the project has it', async () => {
    const root = scratch()
    await keepAnswer(root, 'myapp.test', 'own')
    // The guard started without it (its file couldn't be read then).
    const { guard, request } = guarded()
    leads['myapp.test'] = ['203.0.113.9']
    const { names } = await opened(root, guard)
    expect(names.own('https://myapp.test')).toBe(true)
    expect(await request('https://myapp.test/', '203.0.113.9')).toBe('not sent')
  })

  test('taken back, it’s asked again', async () => {
    const root = scratch()
    await keepAnswer(root, 'myapp.test', 'own')
    const { names, card } = await opened(root)
    names.forget('myapp.test')
    expect(names.own('https://myapp.test')).toBe(false)
    void names.ask('https://myapp.test', 'typed')
    await settled()
    expect(card()?.name).toBe('myapp.test')
  })

  test('taken back for one project just as another says yes, it’s still held', async () => {
    setSystemTime(new Date(Date.UTC(2026, 0, 1)))
    const [first, second] = [scratch(), scratch()]
    await keepAnswer(first, 'myapp.test', 'own')
    let gone = () => {}
    const fake = fakeSession()
    const guard = new NameGuard(async () => (await listNames()).filter(({ own }) => own))
    guard.watch(fake.session, {
      onPage: (_details, callback) => callback({}),
      onSend: { urls: [], run: (_details, callback) => callback({}) },
      // The page of the project that asks takes a moment to go.
      leave: async ({ by }) => {
        if (by) await new Promise<void>((resolve) => (gone = resolve))
        return () => {}
      },
    })
    const { names, answer } = await opened(second, guard)
    const asked = names.ask('https://myapp.test', 'typed')
    await settled()
    const answered = answer(true)
    await settled()
    await takeBack(first, 'myapp.test')
    await guard.release(['myapp.test'])
    gone()
    await answered
    expect(await asked).toBe('own')
    leads['myapp.test'] = ['203.0.113.9']
    setSystemTime(new Date(Date.now() + 2000))
    expect(names.own('https://myapp.test')).toBe(true)
    expect(await fake.request('https://myapp.test/', '203.0.113.9')).toBe('not sent')
    // Once that project is closed and has no answer kept, nothing holds it any more.
    await takeBack(second)
    names.close()
    await guard.release(['myapp.test'])
    expect(await fake.request('https://myapp.test/', '203.0.113.9')).toBe('opened')
  })

  test('a name that isn’t held is nobody’s app, whatever was kept', async () => {
    const root = scratch()
    await keepAnswer(root, 'myapp.test', 'own')
    const { guard } = guarded(['myapp.test'])
    const { names } = await opened(root, guard)
    expect(names.own('https://myapp.test')).toBe(true)
    // Let go of while the project was opening, say, which didn't hear that it was taken back.
    guard.has = () => false
    expect(names.own('https://myapp.test')).toBe(false)
    expect(names.list()).toEqual([])
  })

  test('an agent hears that only the user can answer', () => {
    const state = {
      project: { root: '/app', name: 'app', custom: null },
      setup: null,
      devServer: { status: 'idle' },
      preview: { url: null, error: null },
      nameQuestion: { name: 'myapp.test' },
    }
    expect(startupFailure(state as never)).toContain('Only they can answer')
  })
})

describe('every request to such a name', () => {
  beforeEach(() => setSystemTime(new Date(Date.UTC(2026, 0, 1))))
  const later = () => setSystemTime(new Date(Date.now() + 2000))

  test('goes out only while the name leads here', async () => {
    const { guard, request } = guarded(['myapp.test'])
    await guard.ready()
    expect(await request('https://myapp.test/', '127.0.0.1')).toBe('opened')
    leads['myapp.test'] = ['203.0.113.9']
    later()
    for (const type of ['mainFrame', 'subFrame', 'script', 'xhr', 'webSocket'])
      expect(await request('https://myapp.test/', '203.0.113.9', type)).toBe('not sent')
    expect(await request('wss://myapp.test/hmr', undefined, 'webSocket')).toBe('not sent')
    expect(await request('https://user:secret@myapp.test/')).toBe('not sent')
    expect(await request('http://myapp.test:8080/')).toBe('not sent')
    // Back again (Herd was restarted): it works again.
    leads['myapp.test'] = ['127.0.0.1']
    later()
    expect(await request('https://myapp.test/', '127.0.0.1')).toBe('opened')
  })

  test('an answer from another computer is dropped, however the name was looked up', async () => {
    const { guard, pages, request } = guarded(['myapp.test'])
    await guard.ready()
    for (const type of ['mainFrame', 'script', 'xhr', 'image']) {
      expect(await request('https://myapp.test/', '203.0.113.9', type)).toBe('dropped')
      setSystemTime(new Date(Date.now() + STRAYED_MS))
    }
    // One that doesn't say where it came from (the browser's cache) isn't sure to be the app's.
    expect(await request('https://myapp.test/', undefined, 'script')).toBe('dropped')
    expect(pages).toEqual([])
    expect(await request('https://myapp.test/', '::1')).toBe('opened')
    expect(pages).toEqual(['https://myapp.test/'])
  })

  // The browser would use the connection again, and where it found the name, whatever a look-up
  // says since.
  test('after such an answer nothing goes to the name until all of that is forgotten', async () => {
    const { guard, cleared, request } = guarded(['myapp.test', 'other.test'])
    await guard.ready()
    const away = () => request('https://myapp.test/', '203.0.113.9', 'script')
    // Many at once, which all went out before the first answer came: forgotten once for them all.
    const answers = await Promise.all(Array.from({ length: 20 }, away))
    expect(new Set(answers)).toEqual(new Set(['dropped']))
    expect(cleared).toEqual(['look-ups', 'connections', 'look-ups'])
    for (const url of ['https://myapp.test/', 'http://myapp.test:8080/', 'wss://myapp.test/hmr']) {
      expect(await request(url, '127.0.0.1')).toBe('not sent')
      expect((await guard.leads(url)).to).toBe('elsewhere')
    }
    expect(await request('https://other.test/', '127.0.0.1')).toBe('opened')
    setSystemTime(new Date(Date.now() + STRAYED_MS - 1))
    expect(await away()).toBe('not sent')
    setSystemTime(new Date(Date.now() + 1))
    expect(await request('https://myapp.test/', '127.0.0.1')).toBe('opened')
    expect(cleared.filter((what) => what === 'connections')).toHaveLength(1)

    // A page that brings it about again and again, by a name whose owner it is, can't have the
    // other previews connect anew more often than that.
    cleared.length = 0
    const start = Date.now()
    while (Date.now() < start + 4 * STRAYED_MS) {
      await away()
      setSystemTime(new Date(Date.now() + 100))
    }
    expect(cleared.filter((what) => what === 'connections')).toHaveLength(4)
  })

  test('one that doesn’t say where it came from has nobody connect anew', async () => {
    const { guard, cleared, request } = guarded(['myapp.test'])
    await guard.ready()
    expect(await request('https://myapp.test/', undefined, 'script')).toBe('dropped')
    expect(await request('https://myapp.test/', '127.0.0.1', 'script')).toBe('opened')
    expect(cleared).not.toContain('connections')
  })

  // Nobody checks where the answer to a web socket came from.
  test('goes where the name leads now, though the browser found it elsewhere before', async () => {
    for (const asked of [false, true]) {
      const { guard, cleared, goesTo, request } = guarded(['myapp.test'])
      await guard.ready()
      const hotReload = () => request('wss://myapp.test/hmr', '127.0.0.1', 'webSocket')
      leads['myapp.test'] = ['203.0.113.9']
      if (asked) expect(await hotReload()).toBe('not sent')
      // A page can have a name looked up ahead, which asks nobody.
      expect(await goesTo('myapp.test')).toBe('203.0.113.9')
      leads['myapp.test'] = ['127.0.0.1']
      later()
      cleared.length = 0
      expect(await hotReload()).toBe('opened')
      expect(await goesTo('myapp.test')).toBe('127.0.0.1')
      // Once for each look-up. No answer came from there, so no connection has to go.
      expect(await hotReload()).toBe('opened')
      expect(cleared).toEqual(['look-ups'])
    }
  })

  test('goes past the browser’s cache, which holds what nobody checked', async () => {
    const { guard, others, sent } = guarded(['myapp.test'])
    await guard.ready()
    for (const url of ['https://myapp.test/app.js', 'http://myapp.test:5173/@vite/client'])
      expect(await sent(url)).toEqual({ Accept: '*/*', Pragma: 'no-cache' })
    // Every other one as it was, through the preview's own listener where it has one.
    for (const url of ['http://127.0.0.1/', 'https://example.com/', 'https://sub.myapp.test/'])
      expect(await sent(url)).toEqual({ Accept: '*/*' })
    expect(others).toEqual(['http://127.0.0.1/'])
  })

  test('a page that brings its own address isn’t taken, from anywhere', async () => {
    const { guard, pages, request } = guarded(['myapp.test'])
    await guard.ready()
    const from = (type: string, as = 'mainFrame', url = 'http://localhost:3000/shop') =>
      request(url, '127.0.0.1', as, type)
    for (const type of [
      'application/signed-exchange;v=b3',
      'Application/Signed-Exchange ; V=b3',
      ' application/signed-exchange',
      // Sent twice, Chromium goes by the last.
      'text/html, application/signed-exchange;v=b3',
    ])
      for (const as of ['mainFrame', 'subFrame', 'other'])
        expect(await from(type, as)).toBe('dropped')
    expect(await from('application/signed-exchange', 'mainFrame', 'https://example.com/')).toBe(
      'dropped',
    )
    expect(pages).toEqual([])
    expect(await from('text/html')).toBe('opened')
  })

  test('an address Node.js can’t read is let by, unless it could be such a name', async () => {
    const { guard, pages, request } = guarded(['myapp.test'])
    await guard.ready()
    const odd = 'http://a%20b.example/'
    expect(() => new URL(odd)).toThrow()
    expect(await request(odd, '203.0.113.9')).toBe('opened')
    expect(await request(`${odd}?for=myapp.test`, undefined, 'script')).toBe('opened')
    expect(pages).toEqual([odd])
    expect(await request('http://a%20b.myapp.test/', '203.0.113.9')).toBe('dropped')
    expect(await guard.lets({ url: 'http://a%20b.myapp.test/', resourceType: 'script' })).toBe(
      false,
    )
    expect((await guard.leads(odd)).to).toBe('elsewhere')
    expect(await guard.read(odd)).toBeNull()
  })

  test('a proxy only some kinds of request go through is found for each', async () => {
    const { guard, request } = guarded(['myapp.test'])
    await guard.ready()
    // As Chromium takes a proxy that's set for https only: web sockets go through it, plain ones too.
    proxies = { 'ws://myapp.test': 'PROXY proxy.corp:8080', 'https://myapp.test': 'DIRECT' }
    const socket = (url: string) => request(url, undefined, 'webSocket')
    expect(await request('http://myapp.test/', '127.0.0.1')).toBe('opened')
    expect(await socket('ws://myapp.test/hmr')).toBe('not sent')
    expect(await request('https://myapp.test/', '127.0.0.1')).toBe('opened')
    expect(await socket('wss://myapp.test/hmr')).toBe('opened')
  })

  test('one page’s many requests look the name up once', async () => {
    const { guard, looked, request } = guarded(['myapp.test'])
    await guard.ready()
    for (let i = 0; i < 20; i++) await request(`https://myapp.test/${i}.js`, '127.0.0.1', 'script')
    expect(looked).toEqual(['myapp.test'])
  })

  test('other addresses are left alone, and the preview hears of pages only', async () => {
    const { guard, pages, looked, request } = guarded(['myapp.test'])
    await guard.ready()
    for (const url of [
      'https://example.com/',
      'https://sub.myapp.test/',
      'http://localhost:3000/',
    ]) {
      expect(await request(url, '203.0.113.9')).toBe('opened')
      expect(await request(url, '203.0.113.9', 'script')).toBe('opened')
    }
    expect(pages).toHaveLength(3)
    expect(looked).toEqual([])
  })

  test('without any names, it’s as it always was', async () => {
    const { guard, pages, request } = guarded()
    await guard.ready()
    expect(await request('https://myapp.test/', '203.0.113.9')).toBe('opened')
    expect(pages).toEqual(['https://myapp.test/'])
  })

  test('a name one project gave up is still held for another that has it', async () => {
    const { guard, keep, request } = guarded(['myapp.test', 'other.test'])
    await guard.ready()
    leads['myapp.test'] = leads['other.test'] = ['203.0.113.9']
    keep(['myapp.test'])
    await guard.release(['myapp.test', 'other.test'])
    expect(await request('https://myapp.test/', '203.0.113.9')).toBe('not sent')
    expect(await request('https://other.test/', '203.0.113.9')).toBe('opened')
  })

  test('source maps are read through it, from such names only', async () => {
    const { guard } = guarded(['myapp.test'])
    await guard.ready()
    expect(await guard.read('https://myapp.test/app.js')).toBe('code')
    expect(await guard.read('https://example.com/app.js')).toBeNull()
  })
})

// Their addresses are made up here, and so is which network they're on (`machines`): vm-network.ts
// finds that out, and has tests of its own.
describe('an app in a virtual machine on this computer', () => {
  const url = 'https://vm.test/'
  /** Certificates as a tool in a machine makes one for itself, trusted nowhere */
  const pems = { own: '', other: '', stranger: '' }
  // Not in a test's five seconds: the first start of openssl alone has taken Windows that long.
  beforeAll(() => {
    for (const name of ['own', 'other', 'stranger'] as const)
      pems[name] = certificate([name]).cert.toString()
  }, 60_000)
  beforeEach(() => {
    setSystemTime(new Date(Date.UTC(2026, 0, 1)))
    leads['vm.test'] = ['192.168.64.3']
  })
  const later = () => setSystemTime(new Date(Date.now() + 2000))
  const to = async (name: string) => (await whereLeads(`https://${name}`, lookUp)).to

  test('counts only if every address is a machine’s, never with another one among them', async () => {
    expect(await whereLeads(url, lookUp)).toEqual({ to: 'here', address: '192.168.64.3', vm: true })
    leads = {
      // OrbStack gives both.
      'web.orb.local': ['192.168.64.5', 'fd07:b51a:cc66::5'],
      'nas.test': ['192.168.1.20'],
      'lan-too.test': ['192.168.64.3', '192.168.1.20'],
      'public-too.test': ['192.168.64.3', '203.0.113.9'],
      'this-too.test': ['127.0.0.1', '192.168.64.3'],
    }
    expect(await to('web.orb.local')).toBe('here')
    expect(await to('nas.test')).toBe('network')
    expect(await to('lan-too.test')).toBe('network')
    expect(await to('public-too.test')).toBe('elsewhere')
    expect(await to('this-too.test')).toBe('itself')
    proxies = { 'web.orb.local': 'PROXY proxy.corp:8080' }
    expect(await to('web.orb.local')).toBe('proxy')
  })

  // What answers there is on this computer itself: the card would be wrong to call it a machine.
  test('this computer’s own address on such a network is never a machine’s', async () => {
    leads = {
      'gateway.test': ['192.168.64.1'],
      'gateway-6.test': ['fd07:b51a:cc66::1'],
      'my-mac.local': ['fe80::5', '192.168.64.1', '192.168.1.5', '127.0.0.1'],
      'machine-too.test': ['192.168.64.3', '192.168.64.1'],
      'public-too.test': ['192.168.64.1', '203.0.113.9'],
    }
    const { names, cards } = await opened(scratch())
    const leadsHere =
      /^(\S+) leads to .* own address on a network\. Have it lead to 127\.0\.0\.1 only/
    for (const name of ['gateway.test', 'gateway-6.test', 'my-mac.local', 'machine-too.test'])
      expect(await names.ask(`https://${name}/`, 'start'), name).toEqual({
        refused: expect.stringMatching(leadsHere),
      })
    for (const number of ['192.168.64.1', '192.168.1.5'])
      expect(await names.ask(`http://${number}:3000/`, 'start'), number).toEqual({
        refused: expect.stringMatching(
          /^192\.168\.\S+ is .* own address on a network\. Use localhost/,
        ),
      })
    expect(cards).toEqual([])
    expect(await to('public-too.test')).toBe('elsewhere')
  })

  // A machine that leads its own name there would have its page read what listens on this computer.
  test('a machine’s name can’t go on to this computer’s own address, nor be answered from it', async () => {
    const { guard, request } = guarded(['vm.test'], { vm: true })
    await guard.ready()
    expect(await request(url, '192.168.64.1')).toBe('dropped')
    setSystemTime(new Date(Date.now() + STRAYED_MS))
    leads['vm.test'] = ['192.168.64.1']
    expect(await request(url, '192.168.64.1')).toBe('not sent')
    expect((await guard.leads(url)).to).toBe('itself')
  })

  test('a number is taken as it is, without a look-up', async () => {
    const asked: string[] = []
    const addresses = async (name: string) => {
      asked.push(name)
      return ['127.0.0.1']
    }
    const found = await whereLeads('http://192.168.64.3:3000', { ...lookUp, addresses })
    expect(found).toEqual({ to: 'here', address: '192.168.64.3', vm: true })
    expect(asked).toEqual([])
    expect((await whereLeads('http://192.168.1.1/', lookUp)).to).toBe('network')
  })

  test('macOS keeping Gui from it is said, with where to allow it', async () => {
    const found = await whereLeads(url, { ...lookUp, vm: async () => 'blocked' as const })
    expect(found).toEqual({ to: 'blocked', address: null })
    expect(nameRefusal(url, found)).toContain('Privacy & Security → Local Network')
  })

  test('the card says it’s a machine, and the yes is kept as one', async () => {
    const root = scratch()
    const { guard } = guarded()
    const { names, card, answer } = await opened(root, guard)
    for (const [address, vm] of [
      ['https://vm.test/', true],
      ['http://192.168.64.3:3000/', true],
      ['https://myapp.test/', false],
    ] as const) {
      const asked = names.ask(address, 'typed')
      await settled()
      expect(card()).toMatchObject({ url: address, vm })
      // Also once its window has come forward.
      names.shown()
      expect(card()).toMatchObject({ vm, seen: 1 })
      await answer(true)
      expect(await asked).toBe('own')
      expect(names.own(address)).toBe(true)
      expect((await guard.leads(address)).to).toBe('here')
      expect(await names.ask(address, 'typed')).toBe('own')
    }
    expect(names.own('http://192.168.64.4:3000/')).toBe(false)
    expect(await listNames()).toEqual([
      { root, name: 'vm.test', own: true, vm: true },
      { root, name: '192.168.64.3', own: true, vm: true },
      { root, name: 'myapp.test', own: true, vm: false },
    ])
    const again = await opened(root)
    expect(again.names.own('https://vm.test:8443/')).toBe(true)
  })

  test('a computer on the same network isn’t asked about, and the user hears what to do', async () => {
    leads['nas.test'] = ['192.168.1.20']
    const { names, cards } = await opened(scratch())
    for (const address of ['http://nas.test', 'http://192.168.1.20:3000'])
      expect(await names.ask(address, 'start')).toEqual({
        refused: expect.stringMatching(/start it and set its network to Shared or NAT/),
      })
    expect(cards).toEqual([])
  })

  test('goes on at another address the machine got, without asking', async () => {
    const { guard, request } = guarded(['vm.test'], { vm: true })
    await guard.ready()
    expect(await request(url, '192.168.64.3')).toBe('opened')
    leads['vm.test'] = ['192.168.64.17']
    later()
    expect(await request(url, '192.168.64.17')).toBe('opened')
  })

  // At home the machine was at that address. In a café, or with the machine off, a stranger is.
  test('isn’t the app where its address is no longer on a network in this computer', async () => {
    for (const name of ['vm.test', '192.168.64.3']) {
      const { guard, request } = guarded([name], { vm: true })
      await guard.ready()
      machines = ['192.168.64.']
      expect(await request(`http://${name}/`, '192.168.64.3')).toBe('opened')
      machines = []
      later()
      for (const type of ['mainFrame', 'script', 'webSocket'])
        expect(await request(`http://${name}/`, '192.168.64.3', type)).toBe('not sent')
      expect((await guard.leads(`http://${name}/`)).to).toBe('network')
      later()
    }
  })

  test('an answer from anywhere but such a network is dropped', async () => {
    const { guard, pages, request } = guarded(['vm.test'], { vm: true })
    await guard.ready()
    for (const ip of ['203.0.113.9', '192.168.1.20', '127.0.0.1']) {
      expect(await request(url, ip), ip).toBe('dropped')
      // And nothing more goes there for a while.
      expect(await request(url, '192.168.64.3')).toBe('not sent')
      setSystemTime(new Date(Date.now() + STRAYED_MS))
    }
    expect(await request(url, undefined, 'script')).toBe('dropped')
    expect(pages).toEqual([])
    // Nor may a machine answer for a name on this computer itself.
    const here = guarded(['myapp.test'])
    await here.guard.ready()
    expect(await here.request('https://myapp.test/', '192.168.64.3')).toBe('dropped')
  })

  test('its network is looked at anew for a look-up, whatever was just found for another', async () => {
    const { guard, request } = guarded(['web.test', 'vm.test'], { vm: true })
    leads['web.test'] = ['192.168.64.3']
    await guard.ready()
    expect(await request('https://web.test/', '192.168.64.3')).toBe('opened')
    machines = []
    expect(await request(url, '192.168.64.3')).toBe('not sent')
  })

  // The yes was to what the card said. A machine that could lead its own name to 127.0.0.1 would
  // read what listens on this computer; a name on this computer mustn't become a machine's.
  test('a name goes from this computer to a machine, or back, only with another yes', async () => {
    const root = scratch()
    await keepAnswer(root, 'vm.test', 'own')
    await keepAnswer(root, 'myapp.test', 'own-vm')
    const { guard, request } = guarded()
    const { names } = await opened(root, guard)
    for (const [address, ip] of [
      ['https://vm.test/', '192.168.64.3'],
      ['https://myapp.test/', '127.0.0.1'],
    ] as const) {
      expect(await request(address, ip)).toBe('not sent')
      const found = await guard.leads(address)
      expect(found.to).toBe('moved')
      expect(nameRefusal(address, found)).toContain('Click Revoke')
    }
    // Taken back, it's asked anew, with what's true now on the card.
    await takeBack(root, 'vm.test')
    names.forget('vm.test')
    await guard.release(['vm.test'])
    expect((await guard.leads('https://vm.test/')).to).toBe('here')
  })

  test('its own certificate is taken, exactly the one the machine shows, and no other', async () => {
    const { own, other, stranger } = pems
    certificates = { '192.168.64.3:443': own, '192.168.64.3:8443': other }
    const { guard, request, shown } = guarded(['vm.test'], { vm: true })
    await guard.ready()
    await request(url, '192.168.64.3')
    expect(await guard.vouches('vm.test', own)).toBe(true)
    expect(shown).toEqual(['vm.test at 192.168.64.3:443'])
    // Somebody else's for the same name, and one that can't be read.
    expect(await guard.vouches('vm.test', stranger)).toBe(false)
    expect(await guard.vouches('vm.test', 'no certificate')).toBe(false)
    // At another port only once a request went there.
    expect(await guard.vouches('vm.test', other)).toBe(false)
    await request('wss://vm.test:8443/hmr', undefined, 'webSocket')
    expect(await guard.vouches('vm.test', other)).toBe(true)
    // Nor once its address leads to somebody else's computer, which isn't even asked.
    machines = []
    later()
    shown.length = 0
    expect(await guard.vouches('vm.test', own)).toBe(false)
    expect(shown).toEqual([])
  })

  test('nobody else’s is: a website’s, a machine’s without a yes, a name’s on this computer', async () => {
    const { own } = pems
    certificates = { '192.168.64.3:443': own, '127.0.0.1:443': own }
    const { guard, request, shown } = guarded(['myapp.test'])
    await guard.ready()
    for (const name of ['myapp.test', 'vm.test', 'example.com']) {
      await request(`https://${name}/`, '127.0.0.1')
      expect(await guard.vouches(name, own), name).toBe(false)
    }
    expect(shown).toEqual([])
  })

  test('may be the address set for the project, or a number', async () => {
    const at = (address: string) => whereLeads(address, lookUp)
    const attach = (address: string) =>
      validateStartCommand(scratch(), { mode: 'attach', url: address }, at)
    expect((await attach('vm.test')).url).toBe('http://vm.test/')
    expect((await attach('192.168.64.3:3000')).url).toBe('http://192.168.64.3:3000/')
    await expect(attach('192.168.1.20:3000')).rejects.toThrow('Shared or NAT')
    await expect(attach('http://8.8.8.8')).rejects.toThrow('address must be on')
  })
})

describe('where an answer counts', () => {
  const own = new Set(['myapp.test'])
  const url = 'https://myapp.test/admin'

  test('the project’s own preview; not a remote tab’s, a canvas’s or another project’s', () => {
    expect(isOwnName(url, own)).toBe(true)
    expect(isAllowedAppUrl(url, null, own)).toBe(true)
    expect(isAllowedAppUrl('https://sub.myapp.test/', null, own)).toBe(false)
    // A remote tab is its approved origin's, whatever else is handed in.
    expect(isAllowedAppUrl(url, 'http://100.64.0.10:5173', own)).toBe(false)
    // A canvas and another project have no such names.
    expect(isAllowedAppUrl(url, null, undefined)).toBe(false)
    expect(isAllowedAppUrl(url, null, new Set(['other.test']))).toBe(false)
  })

  test('a remote preview can’t be opened at one, nor does a canvas’s picture treat it as the app', () => {
    expect(() => parseRemotePreviewUrl(url)).toThrow()
    // A website in a frame, as it would be without any answer; as the page itself, nothing.
    const board = 'http://abc123.localhost:41234'
    expect(isAllowedCaptureNavigation(url, board, false)).toBe(true)
    expect(isAllowedCaptureNavigation(url, board, true)).toBe(false)
  })

  test('the agent’s page tools act on it only with the user’s yes', async () => {
    let at = url
    const tools = (names: ReadonlySet<string> | undefined, more: object = {}) =>
      new PageTools({
        kind: 'app',
        wc: { isDestroyed: () => false, getURL: () => at, getTitle: () => '' },
        live: () => true,
        origins: () => ['https://myapp.test', 'http://myapp.test'],
        ownNames: () => names,
        ...more,
      } as never) as unknown as { assertLoaded(): void }
    expect(() => tools(own).assertLoaded()).not.toThrow()
    expect(() => tools(undefined).assertLoaded()).toThrow('not showing the local dev server')
    expect(() => tools(new Set(['other.test'])).assertLoaded()).toThrow()
    expect(() =>
      tools(own, { remoteOrigin: () => 'http://100.64.0.10:5173' }).assertLoaded(),
    ).toThrow('remote dev server')
    expect(() => tools(own, { kind: 'website' }).assertLoaded()).not.toThrow()
    // A page it leads to, and a port nobody showed.
    for (const other of ['https://sub.myapp.test/', 'https://myapp.test:9000/']) {
      at = other
      expect(() => tools(own).assertLoaded()).toThrow()
    }
  })
})

describe('an address set for the project', () => {
  const at = (url: string) => whereLeads(url, lookUp)

  test('may have a name that leads here, and that says nothing yet of whose it is', async () => {
    const root = scratch()
    const start = await validateStartCommand(root, { mode: 'attach', url: 'myapp.test' }, at)
    expect(start).toEqual({ mode: 'attach', url: 'http://myapp.test/', logFile: null })
    await saveStartCommand(root, start)
    const { names } = await opened(root)
    expect(names.own('http://myapp.test/')).toBe(false)
    const spawned = { command: 'composer dev', dir: '', url: 'https://myapp.test' }
    expect(await validateStartCommand(root, spawned, at)).toEqual({
      command: 'composer dev',
      dir: null,
      url: 'https://myapp.test/',
    })
  })

  test('is refused with a name that leads anywhere else', async () => {
    const root = scratch()
    leads['myapp.test'] = ['203.0.113.9']
    const attach = (url: string) => validateStartCommand(root, { mode: 'attach', url }, at)
    await expect(attach('https://myapp.test')).rejects.toThrow('must be on')
    await expect(attach('https://missing.test')).rejects.toThrow('find missing.test')
    await expect(attach('https://user:pw@other.test')).rejects.toThrow('must be on')
  })

  test('starts nothing by itself: a saved name still needs the yes', () => {
    expect('error' in validateStartCommandUrl('https://myapp.test')).toBe(true)
    expect('url' in validateStartCommandUrl('https://myapp.test', () => true)).toBe(true)
  })
})
