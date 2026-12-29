import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as appAddress from '../src/main/app-address'
import * as containers from '../src/main/containers'
import * as ports from '../src/main/ports'
import { ELECTRON_EXPORTS } from './electron-stand-in'

/*
 * Finding the app while its server starts, one look at a time: what listens, what is printed
 * and what each port answers are given by hand, in the order under test. The clock stands
 * still, so nothing here is found by waiting for it to settle.
 */
type Kind = appAddress.PageKind
interface Asked {
  url: string
  path: string
  host: string
  timeout?: number
  /** A page's own look at whether it's only words (`onlyWords`) takes true or false. */
  answer(kind: Kind | boolean, status?: number): Promise<void>
  /** Its answer takes longer than one that's ready does. */
  late(): Promise<void>
}

const realAddress = { ...appAddress }
const realPorts = { ...ports }
const realContainers = { ...containers }
/** Ports of containers this project's `docker compose up` runs, and how often Docker was asked */
let composed: number[] = []
let dockerAsked = 0
let driven = false
let listening: ports.PortListener[] = []
/** All that listens on any port, others' included; null when the system won't say */
let everyone: ports.PortListener[] | null = null
let asked: Asked[] = []
/** Ports that take connections, whoever's they are */
let open: number[] = []
/** Holds up the look at who else is on a port */
let looking: Promise<void> | null = null

const probe = (url: string, host: string, path = '/', late?: () => void, timeout?: number) =>
  new Promise<{ kind: Kind; status: number | null }>((resolve) => {
    asked.push({
      url,
      path,
      host,
      timeout,
      answer: async (kind, status = 200) => {
        resolve({ kind: kind as Kind, status })
        await settled()
      },
      late: async () => {
        late?.()
        await settled()
      },
    })
  })
// The whole of it: another file's own stand-in may leave out what a start asks the app.
mock.module('electron', () => ELECTRON_EXPORTS)
mock.module('../src/main/app-address', () => ({
  ...realAddress,
  onlyWords: (url: string, host: string, path = '/') => {
    if (!driven) return realAddress.onlyWords(url, host, path)
    return new Promise<boolean>((resolve) => {
      const answer = async (words: Kind | boolean) => {
        resolve(words === true)
        await settled()
      }
      asked.push({ url: `${url} words?`, path, host, answer, late: async () => {} })
    })
  },
  probeAnswer: (url: string, host: string, path = '/', late?: () => void, timeout?: number) =>
    (driven ? probe : realAddress.probeAnswer)(url, host, path, late, timeout),
  probePage: async (url: string, host: string, path = '/', late?: () => void, timeout?: number) =>
    driven
      ? (await probe(url, host, path, late, timeout)).kind
      : realAddress.probePage(url, host, path, late, timeout),
}))
mock.module('../src/main/ports', () => ({
  ...realPorts,
  listenersOf: async (pid: number) => (driven ? [...listening] : realPorts.listenersOf(pid)),
  listenersOn: async (port: number) => {
    if (!driven) return realPorts.listenersOn(port)
    await looking
    return everyone?.filter((l) => l.port === port) ?? null
  },
  portOpen: async (host: string, port: number) =>
    driven ? open.includes(port) : realPorts.portOpen(host, port),
  processGroups: async (pids: number[]) =>
    driven ? new Map(pids.map((pid) => [pid, pid])) : realPorts.processGroups(pids),
}))

mock.module('../src/main/containers', () => ({
  ...realContainers,
  isOwnContainer: async (port: number) => {
    dockerAsked++
    return composed.includes(port)
  },
}))

const { DevServer } = await import('../src/main/dev-server')

/** Lets everything already due run; the next look by the clock is 400 ms away. */
const settled = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)))

const START = Date.UTC(2026, 0, 1)
let stop = () => {}

/** A server that's starting; `look` looks at its ports now, `print` is a line of its output. */
async function starting(folder = '/project') {
  const server = new DevServer(folder)
  const inner = server as unknown as {
    proc: { pid: number } | null
    run: number
    wakeFind(): void
    onData(chunk: string): void
    findApp(run: number): Promise<void>
  }
  inner.proc = { pid: 1 }
  server.state = { ...server.state, status: 'starting' }
  const likely: (string | null)[] = []
  server.on('likely', (url) => likely.push(url))
  void inner.findApp(inner.run)
  stop = () => {
    inner.proc = null
    inner.run++
    inner.wakeFind()
    void server.dispose()
  }
  await settled()
  return {
    /** The addresses the preview was told to ask for early */
    likely,
    found: () => (server.state.status === 'running' ? server.state.url : null),
    /** The address shown while it starts */
    address: () => server.state.url,
    gotPage: () => server.gotPage,
    look: async () => {
      inner.wakeFind()
      await settled()
    },
    /** Its command ends. */
    end: async () => {
      inner.proc = null
      await settled()
    },
    print: async (line: string) => {
      inner.onData(`${line}\r\n`)
      await settled()
    },
    /** Output as it arrives, which can be cut anywhere. */
    piece: async (text: string) => {
      inner.onData(text)
      await settled()
    },
    server,
  }
}

const listener = (port: number, host = '127.0.0.1') => ({ pid: 1, host, port })
const wait = (ms: number) => setSystemTime(new Date(Date.now() + ms))

beforeEach(() => {
  driven = true
  listening = []
  everyone = null
  asked = []
  open = []
  looking = null
  composed = []
  dockerAsked = 0
  setSystemTime(new Date(START))
})
afterEach(async () => {
  stop()
  await settled()
  driven = false
  setSystemTime()
})
afterAll(() => {
  mock.module('../src/main/app-address', () => realAddress)
  mock.module('../src/main/ports', () => realPorts)
  mock.module('../src/main/containers', () => realContainers)
})

test('an address printed while its port is being asked opens as soon as it answers', async () => {
  const server = await starting()
  listening = [listener(5173)]
  await server.look()
  expect(asked).toHaveLength(1)
  await server.print('  Local: http://localhost:5173/')
  expect(server.found()).toBeNull()
  await asked[0]?.answer('page')
  expect(server.found()).toBe('http://localhost:5173/')
  expect(asked).toHaveLength(1)
})

test('so does one printed with a path, without asking again', async () => {
  const server = await starting()
  listening = [listener(5173)]
  await server.look()
  await server.print('  Local: http://localhost:5173/app/')
  await asked[0]?.answer('page')
  expect(server.found()).toBe('http://localhost:5173/app/')
  expect(asked).toHaveLength(1)
})

test('one printed under another name is asked itself, at once', async () => {
  const server = await starting()
  listening = [listener(8000)]
  await server.look()
  await server.print('Running on http://127.0.0.1:8000')
  expect(asked.map((a) => a.url)).toEqual(['http://localhost:8000/', 'http://127.0.0.1:8000/'])
  // The answer to the other name isn't this one's.
  await asked[0]?.answer('page')
  await server.look()
  expect(server.found()).toBeNull()
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://127.0.0.1:8000/')
  expect(asked).toHaveLength(2)
})

/** An address you can click in a terminal; `end` is one of the two ways to end its parts. */
const link = (url: string, end: string) => `\u001b]8;;${url}${end}${url}\u001b]8;;${end}`

for (const [name, end] of [
  ['a bell', '\u0007'],
  // As FastAPI prints its address.
  ['ESC \\', '\u001b\\'],
]) {
  test(`one printed as a terminal link ending in ${name} is read like any other`, async () => {
    const server = await starting()
    listening = [listener(8000)]
    await server.print(`Server started at ${link('http://127.0.0.1:8000', end)}`)
    expect(asked.at(-1)?.url).toBe('http://127.0.0.1:8000/')
    await asked.at(-1)?.answer('page')
    expect(server.found()).toBe('http://127.0.0.1:8000/')
  })

  test(`so is one that arrives in pieces, ending in ${name}`, async () => {
    const server = await starting()
    listening = [listener(8000)]
    const whole = `Server started at ${link('http://127.0.0.1:8000', end)}\r\n`
    for (const piece of whole.match(/.{1,7}/gs) ?? []) await server.piece(piece)
    expect(asked.at(-1)?.url).toBe('http://127.0.0.1:8000/')
  })
}

test('one in a frame is read without it, as a Windows terminal prints it', async () => {
  const server = await starting()
  listening = [listener(6007)]
  // Storybook's.
  const over = (spaces: number) => `\u001b[${spaces}C`
  await server.print(`│${over(3)}- Local:${over(12)}http://localhost:6007/${over(9)}│`)
  expect(asked.at(-1)?.url).toBe('http://localhost:6007/')
  await asked.at(-1)?.answer('page')
  expect(server.found()).toBe('http://localhost:6007/')
})

test('an answer over http says nothing about https on the same port', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.look()
  await server.print('ready on https://localhost:3000')
  expect(asked.map((a) => a.url)).toEqual(['http://localhost:3000/', 'https://localhost:3000/'])
  await asked[0]?.answer('page')
  await server.look()
  expect(server.found()).toBeNull()
  await asked[1]?.answer('page')
  expect(server.found()).toBe('https://localhost:3000/')
})

test('an answer from IPv4 says nothing about IPv6', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.look()
  listening = [listener(3000, '[::1]')]
  await server.print('http://localhost:3000/')
  expect(asked.map((a) => a.host)).toEqual(['127.0.0.1', '[::1]'])
  await asked[0]?.answer('page')
  await server.look()
  expect(server.found()).toBeNull()
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/')
})

/*
 * `docker compose up`: Docker itself listens on the app's port, a program this command didn't
 * start. Docker says whose container it is.
 */
const COMPOSE = 'web-1  |   - Local:         http://localhost:3000'

test("a page in this project's own container opens at once", async () => {
  const server = await starting()
  open = [3000]
  composed = [3000]
  await server.print(COMPOSE)
  await server.look()
  await asked[0]?.answer('page')
  await asked[1]?.answer('page')
  expect(asked.map((a) => a.host)).toEqual(['127.0.0.1', '127.0.0.1'])
  expect(server.found()).toBe('http://localhost:3000/')
})

test("another program's page on the port still waits for the safety period", async () => {
  const server = await starting()
  open = [3000]
  await server.print(COMPOSE)
  for (let at = 0; at < 20_000; at += 500) {
    await server.look()
    wait(500)
  }
  expect(asked).toEqual([])
  expect(server.found()).toBeNull()
  // Docker is asked ever more rarely.
  expect(dockerAsked).toBeGreaterThan(2)
  expect(dockerAsked).toBeLessThanOrEqual(7)
  wait(1)
  await server.look()
  await asked[0]?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/')
})

test('a container whose app is still coming up is asked again, and never opened before', async () => {
  const server = await starting()
  open = [3000]
  composed = [3000]
  await server.print(COMPOSE)
  // Docker takes the connection at once, and hangs up; so does an API with no page.
  for (let at = 0; at < 15_000; at += 500) {
    await server.look()
    await asked.at(-1)?.answer('other')
    expect(server.found()).toBeNull()
    wait(500)
  }
  expect(asked.length).toBeLessThanOrEqual(11)
  expect(dockerAsked).toBe(1)
  wait(1500)
  await server.look()
  await asked.at(-1)?.answer('page')
  await server.look()
  await asked.at(-1)?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/')
})

test("a container's API printed first makes way for the web page", async () => {
  const server = await starting()
  open = [4000, 3000]
  composed = [4000, 3000]
  await server.print('api-1  | listening on http://localhost:4000')
  await asked[0]?.answer('other')
  await server.print(COMPOSE)
  const web = () => asked.filter((a) => a.url === 'http://localhost:3000/')
  await web()[0]?.answer('page')
  await server.look()
  await web()[1]?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/')
})

test('Docker is not asked while the port is closed, nor once the command has a port itself', async () => {
  const server = await starting()
  composed = [3000]
  await server.print(COMPOSE)
  await server.look()
  expect(dockerAsked).toBe(0)
  open = [3000]
  listening = [listener(5173)]
  await server.look()
  expect(dockerAsked).toBe(0)
})

test("on a Mac, another program on the port's 127.0.0.1 isn't taken for the app", async () => {
  const own = { ...listener(3000, '*'), six: true as const }
  const other = { ...listener(3000), pid: 2 }
  const server = await starting()
  listening = [own]
  everyone = [own, other]
  await server.look()
  await server.look()
  expect(asked.map((a) => a.host)).toEqual(['127.0.0.1', '[::1]'])
  // The other program's page.
  await asked[0]?.answer('page')
  await server.look()
  expect(server.found()).toBeNull()
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://[::1]:3000/')
})

test('a port of its own is asked where it always was, whoever else has [::1]', async () => {
  const own = { ...listener(3000, '*'), six: true as const }
  const server = await starting()
  listening = [own]
  everyone = [own]
  await server.look()
  await server.look()
  await asked[0]?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/')
  expect(asked.map((a) => a.host)).toEqual(['127.0.0.1'])
  stop()

  asked = []
  const beside = await starting()
  everyone = [own, { ...listener(3000, '[::1]'), pid: 2 }]
  await beside.look()
  await beside.look()
  await asked[0]?.answer('page')
  expect(beside.found()).toBe('http://127.0.0.1:3000/')
  expect(asked.map((a) => a.host)).toEqual(['127.0.0.1'])
})

test('a port that closed takes its answer with it, even one still on its way', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.look()
  listening = []
  await server.look()
  listening = [listener(3000)]
  await server.print('http://localhost:3000/')
  expect(asked).toHaveLength(2)
  await asked[0]?.answer('page')
  await server.look()
  expect(server.found()).toBeNull()
  await asked[1]?.answer('other')
  await server.look()
  expect(server.found()).toBeNull()
})

test("an API's page found by port still waits for the address that was printed", async () => {
  const server = await starting()
  listening = [listener(4000)]
  await server.look()
  await server.print('Local: http://localhost:5173/')
  await asked[0]?.answer('page')
  await server.look()
  expect(server.found()).toBeNull()
  listening = [listener(4000), listener(5173)]
  await server.look()
  expect(asked[1]?.url).toBe('http://localhost:5173/')
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://localhost:5173/')
})

test('an error before the address was printed is asked again, and only later', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.look()
  await asked[0]?.answer('error-page')
  await server.print('http://localhost:3000/app')
  await server.look()
  expect(server.found()).toBeNull()
  expect(asked).toHaveLength(1)
  wait(1500)
  await server.look()
  expect(asked).toHaveLength(2)
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/app')
})

test('an API that never shows a page still opens once it has settled', async () => {
  const server = await starting()
  listening = [listener(4000)]
  await server.look()
  await server.print('API on http://localhost:4000/v1')
  await asked[0]?.answer('other')
  wait(realAddress.SETTLE_MS - 1)
  await server.look()
  expect(server.found()).toBeNull()
  wait(1)
  await server.look()
  expect(server.found()).toBe('http://localhost:4000/v1')
})

/*
 * Apps under a path: Astro with `base: '/docs'` prints http://localhost:4321/docs and answers
 * `/` with a 404 page. Its banner's path is asked too, and only then.
 */
const ASTRO = '\u001b[2m┃\u001b[22m Local    \u001b[36mhttp://localhost:4321/docs\u001b[39m'
const paths = () => asked.map((a) => a.path)

test('an app under a path opens as soon as that path answers', async () => {
  const server = await starting()
  listening = [listener(4321)]
  await server.print(ASTRO)
  expect(paths()).toEqual(['/'])
  await asked[0]?.answer('error-page')
  expect(paths()).toEqual(['/', '/docs'])
  expect(asked[1]?.host).toBe('127.0.0.1')
  expect(server.found()).toBeNull()
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://localhost:4321/docs')
  expect(asked).toHaveLength(2)
})

test('so does one whose port answered before it was printed', async () => {
  const server = await starting()
  listening = [listener(4321)]
  await server.look()
  await asked[0]?.answer('error-page')
  await server.look()
  expect(paths()).toEqual(['/'])
  await server.print(ASTRO)
  expect(paths()).toEqual(['/', '/docs'])
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://localhost:4321/docs')
})

test('its path stays a page when `/` is asked again meanwhile', async () => {
  const server = await starting()
  listening = [listener(4321)]
  await server.print(ASTRO)
  await asked[0]?.answer('error-page')
  wait(1500)
  await server.look()
  expect(paths()).toEqual(['/', '/docs', '/'])
  // Both answers arrive before the next look.
  void asked[1]?.answer('page')
  await asked[2]?.answer('error-page')
  await server.look()
  expect(server.found()).toBe('http://localhost:4321/docs')
})

test('an app whose first page is a page is asked nothing more, whatever path it printed', async () => {
  const server = await starting()
  listening = [listener(5173)]
  // Vite, SvelteKit, Nuxt and others redirect `/` to their base.
  await server.print('  ➜  Local:   http://localhost:5173/docs/')
  await asked[0]?.answer('page')
  expect(server.found()).toBe('http://localhost:5173/docs/')
  expect(paths()).toEqual(['/'])
})

for (const [name, lines, root] of [
  [
    'FastAPI, which prints its address and its docs',
    ['Server started at http://127.0.0.1:8000', 'Documentation at http://127.0.0.1:8000/docs'],
    'other',
  ],
  [
    'Express, whose own log names only its Swagger page',
    ['Swagger docs at http://localhost:8000/api-docs'],
    'error-page',
  ],
  [
    'a server whose banner has a plain address after the one with a path',
    ['Local: http://localhost:8000/docs', 'Local: http://localhost:8000/'],
    'error-page',
  ],
  ['an API with JSON at `/`', ['Local: http://localhost:8000/docs'], 'other'],
  ['a port that only takes websockets', ['Local: http://localhost:8000/docs'], 'socket'],
] as [string, string[], Kind][]) {
  test(`a web app that starts later still wins over ${name}`, async () => {
    const server = await starting()
    listening = [listener(8000)]
    for (const line of lines) await server.print(line)
    for (const ask of [...asked]) await ask.answer(root)
    await server.look()
    expect(new Set(paths())).toEqual(new Set(['/']))
    wait(1000)
    listening = [listener(8000), listener(5173)]
    await server.print('  ➜  Local:   http://localhost:5173/')
    expect(server.found()).toBeNull()
    await asked.at(-1)?.answer('page')
    expect(server.found()).toBe('http://localhost:5173/')
  })
}

test('a path that hangs holds nothing back, and is asked only once', async () => {
  const server = await starting()
  listening = [listener(4321)]
  await server.print(ASTRO)
  await asked[0]?.answer('error-page')
  wait(1500)
  await server.look()
  await asked[2]?.answer('error-page')
  wait(realAddress.SETTLE_MS - 1500 - 1)
  await server.look()
  expect(server.found()).toBeNull()
  expect(paths()).toEqual(['/', '/docs', '/'])
  wait(1)
  await server.look()
  expect(server.found()).toBe('http://localhost:4321/docs')
})

test('a path that is no page either leaves room for a web app, as before', async () => {
  const server = await starting()
  listening = [listener(4321)]
  await server.print(ASTRO)
  await asked[0]?.answer('error-page')
  await asked[1]?.answer('error-page')
  await server.look()
  expect(server.found()).toBeNull()
  listening = [listener(4321), listener(5173)]
  await server.print('Local: http://localhost:5173/')
  await asked.at(-1)?.answer('page')
  expect(server.found()).toBe('http://localhost:5173/')
})

const NEXT = '   - Local:        http://localhost:3000'
/** Waits for the config to be read, which the clock standing still doesn't hold up. */
async function until(done: () => boolean) {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
  expect(done()).toBe(true)
}

describe('a Next.js app that lives at the path in its config', () => {
  let folder = ''
  const config = (text: string, name = 'next.config.ts') => writeFileSync(join(folder, name), text)
  /** It starts, and has only its 404 at `/`. */
  async function lost() {
    const server = await starting(folder)
    listening = [listener(3000)]
    await server.print(NEXT)
    await asked[0]?.answer('error-page')
    return server
  }
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'gui-next-'))
    config("export default { basePath: '/docs' }")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  test('is shown there once a page answers, and not before', async () => {
    const server = await lost()
    await until(() => asked.length === 2)
    expect(paths()).toEqual(['/', '/docs'])
    expect(server.found()).toBeNull()
    await asked[1]?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/docs')
    expect(server.gotPage()).toBe(true)
  })

  test('but not for good: then its 404 is shown, as before', async () => {
    const server = await lost()
    await until(() => asked.length === 2)
    wait(4000)
    await server.look()
    expect(server.found()).toBeNull()
    expect(asked[1]?.timeout).toBe(realAddress.SLOW_START_MS)
    await asked[1]?.answer('slow')
    expect(server.found()).toBe('http://localhost:3000/')
    expect(paths().filter((path) => path === '/docs')).toHaveLength(1)
  })

  test('and nowhere else when there is no page at the path either', async () => {
    const server = await lost()
    await until(() => asked.length === 2)
    wait(realAddress.SETTLE_MS)
    await server.look()
    expect(server.found()).toBeNull()
    await asked[1]?.answer('error-page')
    expect(server.found()).toBe('http://localhost:3000/')
    expect(server.gotPage()).toBe(false)
  })

  test('a page that turns up at `/` meanwhile doesn’t wait for the path', async () => {
    const server = await lost()
    await until(() => asked.length === 2)
    wait(1500)
    await server.look()
    await asked.at(-1)?.answer('page')
    expect(paths()).toEqual(['/', '/docs', '/'])
    expect(server.found()).toBe('http://localhost:3000/')
  })

  test('is asked anew after it restarts itself with another path', async () => {
    const server = await lost()
    await until(() => asked.length === 2)
    listening = []
    await server.look()
    config("export default { basePath: '/new' }")
    listening = [listener(3000)]
    await server.look()
    await asked[1]?.answer('page')
    expect(server.found()).toBeNull()
    await asked.findLast((ask) => ask.path === '/')?.answer('error-page')
    await until(() => paths().includes('/new'))
    await asked.at(-1)?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/new')
  })

  test('is shown there though `/` takes long to say that it has no page', async () => {
    const server = await starting(folder)
    listening = [listener(3000)]
    await server.print(NEXT)
    await asked[0]?.late()
    await until(() => asked.length === 2)
    expect(paths()).toEqual(['/', '/docs'])
    wait(realAddress.SETTLE_MS)
    await server.look()
    expect(server.found()).toBeNull()
    // Its 404 changes nothing: the path is being asked already.
    await asked[0]?.answer('error-page')
    await server.look()
    expect(server.found()).toBeNull()
    await asked[1]?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/docs')
    expect(server.gotPage()).toBe(true)
    expect(paths()).toEqual(['/', '/docs'])
  })

  test('is asked there late too, when `/` was already slow before its address came', async () => {
    const server = await starting(folder)
    listening = [listener(3000)]
    await server.look()
    await asked[0]?.late()
    expect(paths()).toEqual(['/'])
    await server.print(NEXT)
    await server.look()
    await until(() => asked.length === 2)
    expect(paths()).toEqual(['/', '/docs'])
  })

  test('stays at `/` when that is slow and the path is for production alone', async () => {
    const server = await starting(folder)
    listening = [listener(3000)]
    await server.print(NEXT)
    await asked[0]?.late()
    await until(() => asked.length === 2)
    wait(realAddress.SETTLE_MS)
    await server.look()
    await asked[1]?.answer('error-page')
    expect(server.found()).toBe('http://localhost:3000/')
  })

  test('one whose `/` is a page, or leads to one, is asked nothing more', async () => {
    const server = await starting(folder)
    listening = [listener(3000)]
    await server.print(NEXT)
    await asked[0]?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/')
    expect(paths()).toEqual(['/'])
  })

  test('an API beside it isn’t asked there', async () => {
    const server = await starting(folder)
    listening = [listener(4000)]
    await server.print('Docs at http://localhost:4000')
    await asked[0]?.answer('error-page')
    // Long enough to have read the config.
    await new Promise((resolve) => setTimeout(resolve, 60))
    wait(realAddress.SETTLE_MS)
    await server.look()
    expect(server.found()).toBe('http://localhost:4000/')
    expect(new Set(paths())).toEqual(new Set(['/']))
  })
})

test('a path answering after its port closed says nothing about the next one there', async () => {
  const server = await starting()
  listening = [listener(4321)]
  await server.print(ASTRO)
  await asked[0]?.answer('error-page')
  listening = []
  await server.look()
  listening = [listener(4321)]
  await server.look()
  await asked[1]?.answer('page')
  await server.look()
  expect(server.found()).toBeNull()
  await asked[2]?.answer('error-page')
  expect(paths()).toEqual(['/', '/docs', '/', '/docs'])
  await asked[3]?.answer('page')
  expect(server.found()).toBe('http://localhost:4321/docs')
})

for (const [name, line] of [
  ['Hugo', 'Web Server is available at http://localhost:1313/blog/ (bind address 127.0.0.1) '],
  ['Hugo behind a prefix', '[site] Web Server is available at http://localhost:1313/blog/'],
  ['Jekyll', '    Server address: http://localhost:1313/blog/'],
] as const) {
  for (const root of ['not-found', 'error-page'] as const) {
    test(`the path ${name} prints is asked once \`/\` is a ${root}`, async () => {
      const server = await starting()
      listening = [listener(1313)]
      await server.print(line)
      await asked[0]?.answer(root)
      expect(paths()).toEqual(['/', '/blog/'])
      await asked[1]?.answer('page')
      expect(server.found()).toBe('http://localhost:1313/blog/')
    })
  }
}

test('so is one printed after its port answered', async () => {
  const server = await starting()
  listening = [listener(1313)]
  await server.look()
  await asked[0]?.answer('not-found')
  await server.print('Web Server is available at http://localhost:1313/blog/')
  await server.look()
  expect(paths()).toEqual(['/', '/blog/'])
})

for (const line of [
  'Swagger Server at http://localhost:8000/docs/',
  'Server is available at http://localhost:8000/docs/',
  'Listening at http://localhost:8000/docs/',
  'API server address http://localhost:8000/docs/',
  'See http://localhost:8000/docs/',
]) {
  test(`a Go API's docs aren't taken for the app: ${line}`, async () => {
    const server = await starting()
    listening = [listener(8000)]
    await server.print(line)
    await asked[0]?.answer('not-found')
    await server.look()
    expect(paths()).toEqual(['/'])
    expect(server.found()).toBeNull()
  })
}

/*
 * What stands around an address isn't part of it: Laravel's brackets, Markdown's.
 */
const printedAs = async (line: string) => {
  const server = await starting()
  await server.print(line)
  return server.address()
}

test('an address in brackets is read without them', async () => {
  const laravel = '   INFO  Server running on \u001b[1m[http://127.0.0.1:8000]\u001b[22m.  '
  expect(await printedAs(laravel)).toBe('http://127.0.0.1:8000/')
  stop()
  expect(await printedAs('Server running on [http://[::1]:8000].')).toBe('http://localhost:8000/')
  stop()
  expect(await printedAs('Server running on [http://[::1]].')).toBe('http://localhost/')
  stop()
  expect(await printedAs('at [http://localhost:8000/app/], since 9:00')).toBe(
    'http://localhost:8000/app/',
  )
  stop()
  const markdown = 'Open [http://localhost:8000](http://localhost:8000) to see it'
  expect(await printedAs(markdown)).toBe('http://localhost:8000/')
})

test('brackets of its own stay', async () => {
  expect(await printedAs('http://[::1]:8000/')).toBe('http://localhost:8000/')
  stop()
  expect(await printedAs('http://[::1]')).toBe('http://localhost/')
  stop()
  expect(await printedAs('at http://localhost:8000/a[b]')).toBe('http://localhost:8000/a[b]')
  stop()
  expect(await printedAs('at http://localhost:8000/?ids[]=1&ids[]=2')).toBe(
    'http://localhost:8000/?ids[]=1&ids[]=2',
  )
})

test("Laravel's page opens at once, though its Vite printed first and answers with an error", async () => {
  const server = await starting()
  listening = [listener(5173)]
  await server.print('[vite]   ➜  Local:   http://localhost:5173/')
  await asked[0]?.answer('error-page')
  await server.print('[vite]   ➜  APP_URL: http://localhost')
  listening = [listener(5173), listener(8000)]
  await server.print('[server]    INFO  Server running on [http://127.0.0.1:8000].')
  expect(asked.at(-1)?.url).toBe('http://127.0.0.1:8000/')
  await asked.at(-1)?.answer('page')
  expect(server.found()).toBe('http://127.0.0.1:8000/')
})

test('a page still starting is asked again at the next look, and opens as before if it lasts', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('  ➜ Local:    http://localhost:3000/')
  await asked[0]?.answer('starting')
  // Looks right after each other ask nothing.
  wait(349)
  await server.look()
  expect(asked).toHaveLength(1)
  wait(1)
  await server.look()
  expect(asked).toHaveLength(2)
  // Nor does one while it hasn't answered.
  wait(400)
  await server.look()
  expect(asked).toHaveLength(2)
  await asked[1]?.answer('starting')
  // Asked for as long as it's looked for, which is no longer than before.
  for (let at = 750; at < realAddress.SETTLE_MS; at += 400) {
    expect(server.found()).toBeNull()
    wait(400)
    await server.look()
    await asked.at(-1)?.answer('starting')
  }
  await server.look()
  expect(server.found()).toBe('http://localhost:3000/')
  expect(server.gotPage()).toBe(false)
  expect(asked.length).toBeLessThanOrEqual(7)
})

test('an app under a path that is still starting has its path asked once it is up', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('  ➜ Local:    http://localhost:3000/app/')
  await asked[0]?.answer('starting')
  wait(400)
  await server.look()
  expect(paths()).toEqual(['/', '/'])
  await asked[1]?.answer('error-page')
  expect(paths()).toEqual(['/', '/', '/app/'])
  await asked[2]?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/app/')
})

/*
 * A page that takes a while to answer: the preview may ask for it before the answer, which alone
 * decides what opens.
 */
test('a printed address slow to answer is likely the app, which only its answer makes it', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('- Local:        http://localhost:3000')
  expect(server.likely).toEqual([])
  await asked[0]?.late()
  expect(server.likely).toEqual(['http://localhost:3000/'])
  await server.look()
  expect(server.found()).toBeNull()
  await asked[0]?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/')
  expect(server.gotPage()).toBe(true)
  expect(asked).toHaveLength(1)
  expect(server.likely).toHaveLength(1)
})

test('one that answers at once is not asked for early', async () => {
  const server = await starting()
  listening = [listener(4000)]
  await server.print('API on http://localhost:4000/')
  await asked[0]?.answer('other')
  await asked[0]?.late()
  await server.look()
  expect(server.likely).toEqual([])
})

test('a slow port is likely the app only once its address is printed', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.look()
  await asked[0]?.late()
  await server.look()
  expect(server.likely).toEqual([])
  await server.print('> Ready on http://localhost:3000')
  expect(server.likely).toEqual(['http://localhost:3000/'])
  expect(asked).toHaveLength(1)
})

test('a slow API printed first is asked for early, and the web app opens all the same', async () => {
  const server = await starting()
  listening = [listener(4000), listener(5173)]
  await server.print('API on http://localhost:4000')
  await server.print('  ➜  Local:   http://localhost:5173/')
  // Both are slow: the one printed first, and no other after it.
  void asked[0]?.late()
  await asked[1]?.late()
  expect(server.likely).toEqual(['http://localhost:4000/'])
  // It's let go as soon as it's no page, however long the web app takes yet.
  await asked[0]?.answer('other')
  expect(server.likely).toEqual(['http://localhost:4000/', null])
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://localhost:5173/')
  expect(server.likely).toHaveLength(2)
})

test('one so slow that Gui stops looking stays asked for', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('  - Local:   http://localhost:3000')
  await asked[0]?.late()
  await asked[0]?.answer('slow')
  expect(server.likely).toEqual(['http://localhost:3000/'])
  wait(2600)
  await server.look()
  expect(server.found()).toBe('http://localhost:3000/')
  expect(server.gotPage()).toBe(false)
})

test('one whose server closes its port is let go of, once', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('  - Local:   http://localhost:3000')
  await asked[0]?.late()
  listening = []
  await server.look()
  expect(server.likely).toEqual(['http://localhost:3000/', null])
  // What the old server still answers isn't the new one's.
  listening = [listener(3000)]
  await server.look()
  await asked[0]?.answer('page')
  expect(server.found()).toBeNull()
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/')
  expect(server.likely).toHaveLength(2)
})

test('one stays asked for while Gui looks there again', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('  - Local:   http://localhost:3000')
  await asked[0]?.late()
  await asked[0]?.answer('slow')
  wait(1500)
  await server.look()
  expect(asked).toHaveLength(2)
  expect(server.likely).toEqual(['http://localhost:3000/'])
})

test('one is let go of when its server moves to the other loopback address', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('  - Local:   http://localhost:3000')
  await asked[0]?.late()
  listening = [{ ...listener(3000, '[::1]'), six: true }]
  await server.look()
  expect(asked.map((a) => a.host)).toEqual(['127.0.0.1', '[::1]'])
  expect(server.likely).toEqual(['http://localhost:3000/', null])
})

test('nor does another address that is no page let it go', async () => {
  const server = await starting()
  listening = [listener(3000), listener(4000)]
  await server.print('  - Local:   http://localhost:3000')
  await server.print('API on http://localhost:4000')
  await asked[0]?.late()
  await asked[1]?.answer('other')
  expect(server.likely).toEqual(['http://localhost:3000/'])
})

test('of two slow ones the first printed is the likely one', async () => {
  const server = await starting()
  listening = [listener(3000), listener(5173)]
  await server.look()
  await asked[0]?.late()
  await asked[1]?.late()
  await server.piece('http://localhost:5173/\r\nhttp://localhost:3000/\r\n')
  expect(server.likely).toEqual(['http://localhost:5173/'])
})

test('a server asked once more is not asked for early: a page of errors had its turn', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('http://localhost:3000/')
  await asked[0]?.answer('error-page')
  wait(1500)
  await server.look()
  expect(asked).toHaveLength(2)
  await asked[1]?.late()
  await server.look()
  expect(server.likely).toEqual([])
})

test("another program's port is never asked for early", async () => {
  const server = await starting()
  open = [3000]
  await server.print('proxying http://localhost:3000/')
  // Once nothing of its own came there for long, what answers is looked at as before.
  wait(20_001)
  await server.look()
  const other = asked.find((a) => a.url === 'http://localhost:3000/')
  await other?.late()
  expect(server.likely).toEqual([])
  await other?.answer('page')
  expect(server.found()).toBe('http://localhost:3000/')
})

type Starting = Awaited<ReturnType<typeof starting>>
for (const [name, meanwhile] of [
  ['answered', async () => asked[0]?.answer('other')],
  [
    'closed',
    async (server) => {
      listening = []
      await server.look()
    },
  ],
  ['stopped', (server) => server.end()],
] as [string, (server: Starting) => Promise<void>][]) {
  test(`one that ${name} while Gui looked who else is there is not asked for early`, async () => {
    const server = await starting()
    listening = [listener(3000)]
    await server.print('http://localhost:3000/')
    let seen = () => {}
    looking = new Promise((resolve) => {
      seen = resolve
    })
    await asked[0]?.late()
    await meanwhile(server)
    seen()
    await settled()
    expect(server.likely.filter((url) => url)).toEqual([])
  })
}

test('beside another program, the early address is the one that opens', async () => {
  const own = { ...listener(3000, '*'), six: true as const }
  const server = await starting()
  listening = [own]
  everyone = [own, { ...listener(3000), pid: 2 }]
  await server.print('http://localhost:3000/')
  await server.look()
  await asked[1]?.late()
  expect(asked[1]?.host).toBe('[::1]')
  expect(server.likely).toEqual(['http://[::1]:3000/'])
  await asked[1]?.answer('page')
  expect(server.found()).toBe('http://[::1]:3000/')
})

test('nothing is asked for early once the server stopped, or its port closed', async () => {
  const server = await starting()
  listening = [listener(3000)]
  await server.print('http://localhost:3000/')
  listening = []
  await server.look()
  await asked[0]?.late()
  expect(server.likely).toEqual([])
  listening = [listener(3000)]
  await server.look()
  stop()
  await asked[1]?.late()
  expect(server.likely).toEqual([])
})

/*
 * A front end slower than its API: the API was opened, and the app's page takes over once it's up,
 * if nobody has done anything yet.
 */
async function standingIn(status = 200, line = 'API on http://localhost:4000/v1') {
  const server = await starting()
  /** What the preview says of the page it opened */
  let shown: number | null = 0
  server.server.untouched = () => shown
  listening = [listener(4000)]
  open = [4000]
  await server.print(line)
  await asked[0]?.answer(status === 404 ? 'error-page' : 'other')
  wait(realAddress.SETTLE_MS)
  await server.look()
  expect(server.found()).toStartWith('http://localhost:4000/')
  shown = status
  asked = []
  return {
    ...server,
    /** What the preview shows has this status now; null: somebody used it. */
    shows: (now: number | null) => {
      shown = now
    },
    /** The front end listens, and says so. */
    up: async (text = '  ➜  Local:   http://localhost:4200/', port = 4200) => {
      listening = [...listening, listener(port)]
      open = [...open, port]
      await server.print(text)
    },
  }
}

const API = 'http://localhost:4000/v1'
const WEB = 'http://localhost:4200/'

test("a front end that comes up after its API takes over, if the API still isn't a page", async () => {
  const server = await standingIn()
  wait(9000)
  await server.look()
  expect(asked).toEqual([])
  await server.up()
  await asked[0]?.answer('page')
  expect(server.found()).toBe(API)
  // What's shown is asked at the address it's shown at.
  expect(asked.map((a) => [a.url, a.path])).toEqual([
    [WEB, '/'],
    [API, '/v1'],
  ])
  await asked[1]?.answer('other')
  expect(server.found()).toBe(WEB)
  expect(server.gotPage()).toBe(true)
  // And that's it: another front end changes nothing.
  await server.up('Local: http://localhost:5000/', 5000)
  expect(asked).toHaveLength(2)
})

test("an API whose address has the app by now isn't left: it passes on what the front end has", async () => {
  const server = await standingIn()
  await server.up()
  await asked[0]?.answer('page')
  await asked[1]?.answer('page')
  expect(server.found()).toBe(API)
})

test("an API makes way only for a front end's own banner", async () => {
  const server = await standingIn()
  await server.up('Docs at http://localhost:4300/', 4300)
  await asked[0]?.answer('page')
  expect(asked).toHaveLength(1)
  expect(server.found()).toBe(API)
  // The same port said first in passing, then by its own banner.
  await server.up('proxying / to http://localhost:4200')
  await asked[1]?.answer('page')
  expect(server.found()).toBe(API)
  await server.print('  ➜  Local:   http://localhost:4200/')
  await asked[2]?.answer('page')
  await asked[3]?.answer('other')
  expect(server.found()).toBe(WEB)
})

test('a 404 makes way for any page the server prints, asked where it would open', async () => {
  const server = await standingIn(404, 'Local: http://localhost:4000/')
  await server.up('* Listening on http://localhost:4200/app/')
  expect(asked.map((a) => a.path)).toEqual(['/app/'])
  await asked[0]?.answer('page')
  expect(server.found()).toBe('http://localhost:4200/app/')
})

test('an app that is broken, asks for a password or is still loading makes way for nothing', async () => {
  for (const status of [500, 503, 401, 403, 0]) {
    const server = await standingIn()
    server.shows(status)
    await server.up()
    await asked[0]?.answer('page')
    await asked[1]?.answer('other')
    expect(server.found()).toBe(API)
    stop()
    await settled()
    asked = []
  }
})

test('one whose address was printed before its port opened takes over too', async () => {
  const server = await standingIn(
    404,
    'API on http://localhost:4000/, web on http://localhost:4200/',
  )
  expect(asked).toEqual([])
  listening = [listener(4000), listener(4200)]
  open = [4000, 4200]
  await server.look()
  await asked[0]?.answer('page')
  expect(server.found()).toBe(WEB)
})

test('one that answers before its page is ready is waited for', async () => {
  const server = await standingIn(404)
  await server.up()
  for (const kind of ['slow', 'error-page'] as const) {
    await asked.at(-1)?.answer(kind)
    expect(server.found()).toBe(API)
    wait(2000)
    await server.look()
  }
  expect(asked).toHaveLength(3)
  await asked[2]?.answer('page')
  expect(server.found()).toBe(WEB)
})

test('once somebody did something, the preview never moves and nothing is asked', async () => {
  const server = await standingIn(404)
  server.shows(null)
  await server.look()
  await server.up()
  expect(asked).toEqual([])
  // Not even when it was while the page was being asked.
  const other = await standingIn(404)
  await other.up()
  other.shows(null)
  await asked[0]?.answer('page')
  expect(other.found()).toBe(API)
  wait(5000)
  await other.look()
  expect(asked).toHaveLength(1)
  // Nor in the last moment, while what's shown is asked once more.
  const last = await standingIn()
  await last.up()
  await asked[0]?.answer('page')
  last.shows(null)
  await asked[1]?.answer('other')
  expect(last.found()).toBe(API)
})

test('a banner said again starts nothing over, and only the first ten addresses count', async () => {
  const server = await standingIn(404)
  await server.up()
  await asked[0]?.answer('other')
  await server.print('  ➜  Local:   http://localhost:4200/')
  expect(asked).toHaveLength(1)
  for (let port = 4301; port <= 4310; port++) await server.print(`see http://localhost:${port}/`)
  listening = [listener(4000), listener(4308), listener(4309)]
  open = [4000, 4308, 4309]
  await server.look()
  await asked[1]?.answer('other')
  expect(asked.slice(1).map((a) => a.url)).toEqual(['http://localhost:4308/'])
})

for (const [name, kind] of [
  ['a page', 'page'],
  ['a page that is only slow', 'slow'],
] as const) {
  test(`from ${name}, the preview never moves`, async () => {
    const server = await starting()
    server.server.untouched = () => 404
    listening = [listener(3000)]
    await server.print('Local: http://localhost:3000/')
    await asked[0]?.answer(kind)
    wait(realAddress.SETTLE_MS)
    await server.look()
    listening = [listener(3000), listener(6000)]
    open = [3000, 6000]
    await server.print('Local: http://localhost:6000/')
    await server.look()
    expect(asked.map((a) => a.url)).not.toContain('http://localhost:6000/')
    expect(server.found()).toBe('http://localhost:3000/')
  })
}

for (const line of [
  'Storybook ready at http://localhost:4200/',
  '  - Local:   http://localhost:6006/',
  'Prisma Studio is up on http://localhost:4200',
  '[mail] accessible via http://localhost:4200/',
]) {
  test(`a page beside the app isn't waited for: ${line}`, async () => {
    const server = await standingIn(404)
    await server.up(line, line.includes('6006') ? 6006 : 4200)
    await server.look()
    expect(asked).toEqual([])
  })
}

test("a tool's page isn't waited for behind a 404 either", async () => {
  const server = await standingIn(404)
  await server.up('View the Convex dashboard at http://127.0.0.1:6790/', 6790)
  await server.look()
  expect(asked).toEqual([])
})

/** A page was opened at once, with the line that names it: a tool's, words, or a real one. */
async function opened(line: string, port: number, own = true) {
  const server = await starting()
  let shown: number | null = 0
  server.server.untouched = () => shown
  if (own) listening = [listener(port)]
  open = [port]
  await server.print(line)
  if (!own) {
    wait(20_001)
    await server.look()
  }
  await asked[0]?.answer('page')
  await server.look()
  expect(server.found()).toContain(`:${port}/`)
  shown = 200
  asked = []
  return {
    ...server,
    shows: (now: number | null) => {
      shown = now
    },
    up: async (text = '[web]   ➜  Local:   http://localhost:4200/', at = 4200) => {
      listening = [...listening, listener(at)]
      open = [...open, at]
      await server.print(text)
    },
  }
}

const WORDS = 'Server running on http://localhost:3092'

for (const [line, port, own] of [
  ['Prisma Studio is up on http://localhost:5555', 5555, true],
  ['[db] \x1b[1m Prisma Studio is running at:\x1b[0m http://localhost:51212', 51212, true],
  ['Prisma Studio: http://localhost:5555', 5555, true],
  ['      Studio URL: http://127.0.0.1:54323', 54323, false],
  ['│ Studio  │ http://127.0.0.1:54323     │', 54323, false],
  ['│ Mailpit │ http://127.0.0.1:54324     │', 54324, false],
  ['    Inbucket URL: http://127.0.0.1:54324', 54324, false],
  ['View the Convex dashboard at http://127.0.0.1:6790/', 6790, true],
] as const) {
  test(`a tool's page makes way for the app: ${line.trim()}`, async () => {
    const server = await opened(line, port, own)
    await server.up()
    expect(asked.map((a) => a.url)).toEqual([WEB])
    await asked[0]?.answer('page')
    expect(server.found()).toBe(WEB)
    expect(server.server.gotPage).toBe(true)
  })
}

test('so does an API that greets in words, once a front end of its own is up', async () => {
  const server = await opened(WORDS, 3092)
  await server.up()
  await asked[0]?.answer(true)
  await asked[1]?.answer('page')
  // Asked again, as it may have a page by now.
  await asked[2]?.answer(true)
  expect(asked.map((a) => a.url)).toEqual([
    'http://localhost:3092/ words?',
    WEB,
    'http://localhost:3092/ words?',
  ])
  expect(server.found()).toBe(WEB)
})

for (const [name, first, last] of [
  ["a page stays, and another app of the project's isn't even asked", false, null],
  ['words that turned into a page meanwhile stay', true, false],
] as const) {
  test(name, async () => {
    const server = await opened(WORDS, 3092)
    await server.up()
    await asked[0]?.answer(first)
    await asked[1]?.answer('page')
    await asked[2]?.answer(last ?? false)
    wait(5000)
    await server.look()
    await server.up('  ➜  Local:   http://localhost:4300/', 4300)
    expect(asked.map((a) => a.url)).not.toContain('http://localhost:4300/')
    expect(asked).toHaveLength(first ? 4 : 1)
    expect(server.found()).toBe('http://localhost:3092/')
  })
}

for (const [name, line, port] of [
  ["a Storybook's page", '   - Local:   http://localhost:6006/', 6006],
  ["another studio's page", '[studio] Local: http://localhost:3333/', 3333],
  ['a page beside a word on a tool', 'Prisma Studio: off. Shop: http://localhost:3000/', 3000],
  [
    "a link into the app's own page",
    'Local: http://localhost:3000/ Prisma Studio: http://localhost:3000/db',
    3000,
  ],
] as const) {
  test(`${name} is asked like any other, and stays`, async () => {
    const server = await opened(line, port)
    await server.up()
    expect(asked.map((a) => a.url)).toEqual([expect.stringMatching(/ words\?$/)])
    await asked[0]?.answer(false)
    expect(asked).toHaveLength(1)
    expect(server.found()).toContain(`:${port}/`)
  })
}

test("a page makes way only for a front end's own banner, and nothing is asked until then", async () => {
  const server = await opened('Prisma Studio is up on http://localhost:5555', 5555)
  await server.up('API on http://localhost:4201/', 4201)
  await server.up('Storybook: Local: http://localhost:4202/', 4202)
  await server.up('  ➜  Local:   http://localhost:4200/')
  expect(asked.map((a) => a.url)).toEqual([WEB])
  await asked[0]?.answer('other')
  expect(server.found()).toBe('http://localhost:5555/')
})

for (const [name, now] of [
  ['somebody did something', null],
  ["it's still loading", 0],
  ['it shows an error', 500],
  ["it's a 404 by now", 404],
] as const) {
  test(`a tool's page stays when ${name}`, async () => {
    const server = await opened('Prisma Studio is up on http://localhost:5555', 5555)
    await server.up()
    server.shows(now)
    await asked[0]?.answer('page')
    expect(server.found()).toBe('http://localhost:5555/')
  })
}

test('after another start, nothing is left of what the last one said', async () => {
  const server = await opened('Prisma Studio is up on http://localhost:5555', 5555)
  expect(Reflect.get(server.server, 'sideTools')).toEqual(new Set([5555]))
  // Nothing real is started: nobody would end it, and the tests wait for it when they're over.
  const spawn = () => {
    throw new Error('Not in a test')
  }
  Object.assign(server.server, { proc: null, spawn })
  await server.server.start('true')
  expect(Reflect.get(server.server, 'sideTools')).toEqual(new Set())
})

test("a port that isn't the server's own is never moved to", async () => {
  const server = await standingIn(404)
  open = [4000, 9000]
  await server.print('  Local:  http://localhost:9000/')
  await server.look()
  expect(asked).toEqual([])
  expect(server.found()).toBe(API)
})

test('a port nobody printed is not asked, and nothing else costs anything meanwhile', async () => {
  const server = await standingIn(404)
  let looks = 0
  listening = new Proxy([...listening, listener(9229)], {
    get: (target, key) => {
      if (key === 'length') looks++
      return Reflect.get(target, key)
    },
  })
  open = [4000, 9229]
  for (let at = 0; at < 30; at++) {
    wait(1000)
    await server.look()
  }
  expect(looks).toBe(0)
  expect(asked).toEqual([])
})

test('a second API is asked ever more rarely, and nothing is after half a minute', async () => {
  const server = await standingIn(404)
  await server.up('Auth on http://localhost:4001', 4001)
  for (let at = 0; at < 29; at++) {
    await asked.at(-1)?.answer('other')
    wait(1000)
    // However often it says so.
    await server.print(`GET http://localhost:4001/${at} 200`)
    await server.look()
  }
  await asked.at(-1)?.answer('other')
  expect(asked.length).toBeGreaterThanOrEqual(3)
  expect(asked.length).toBeLessThanOrEqual(6)
  const before = asked.length
  wait(2000)
  await server.look()
  expect(asked).toHaveLength(before)
  asked = []
  await server.up()
  expect(asked).toEqual([])
  expect(server.found()).toBe(API)
})

for (const [name, change] of [
  ['is being stopped', { stopping: true }],
  ['ended', { proc: null }],
  ['was started again', { run: 7 }],
] as const) {
  test(`once the server ${name}, a page that answers changes nothing`, async () => {
    const server = await standingIn(404)
    await server.up()
    Object.assign(server.server, change)
    await asked[0]?.answer('page')
    expect(server.server.state.url).toBe(API)
  })
}

test("what's logged by then isn't an address an agent may act on", async () => {
  const server = await standingIn()
  await server.print('see http://localhost:9999/')
  expect(server.server.printedOrigins()).toEqual(['http://localhost:4000'])
})

/*
 * Laravel: `composer dev` runs Vite beside a proxy such as Herd's, which serves the app itself at
 * https://myapp.test. Vite prints that address, and has no page of its own.
 */
const VITE = '  \u279c  Local:   http://localhost:5173/'
const VITE_ON_NAME = '  \u279c  Local:   https://myapp.test:5173/'
const APP_URL = '  \u279c  APP_URL: https://myapp.test'

/** What the tab says of names: each is asked about until `answer`, and leads to `at`. */
function named(server: Awaited<ReturnType<typeof starting>>['server']) {
  const said = { own: false, at: { host: '127.0.0.1' } as { host: string } | { refused: string } }
  const questions: { url: string; answer(own: boolean): Promise<void> }[] = []
  server.names = {
    own: () => said.own,
    at: async () => said.at,
    ask: async (url) =>
      said.own ||
      new Promise((resolve) =>
        questions.push({
          url,
          answer: async (own) => {
            said.own = own
            resolve(own)
            await settled()
          },
        }),
      ),
  }
  return { said, questions }
}

/** Vite's own port answers that it has no page there, as often as it's asked. */
const noPage = async () => {
  for (const each of asked.filter(({ url }) => url.includes('5173')))
    await each.answer('error-page')
}

test('an address with a name that the command prints is asked about, and opens on a yes', async () => {
  const server = await starting()
  const { questions } = named(server.server)
  listening = [listener(5173)]
  open = [5173, 443]
  await server.print(VITE)
  await server.print(APP_URL)
  await noPage()
  // Not before the server has had a moment to have a page itself.
  expect(questions).toEqual([])
  for (let i = 0; i < 8; i++) {
    wait(500)
    await server.look()
    await noPage()
  }
  expect(questions.map(({ url }) => url)).toEqual(['https://myapp.test/'])
  expect(server.found()).toBeNull()
  await questions[0]?.answer(true)
  const app = asked.at(-1)
  expect(app).toMatchObject({ url: 'https://myapp.test/', host: '127.0.0.1' })
  await app?.answer('page')
  expect(server.found()).toBe('https://myapp.test/')
})

test('Vite’s Local banner on the app’s name gives way to APP_URL, not the hot-reload port', async () => {
  const server = await starting()
  const { questions } = named(server.server)
  listening = [listener(5173)]
  open = [5173, 443]
  // Laravel's Vite plugin prints the site on the same host Vite serves assets on.
  await server.print(VITE_ON_NAME)
  await server.print(APP_URL)
  await noPage()
  for (let i = 0; i < 8; i++) {
    wait(500)
    await server.look()
    await noPage()
  }
  expect(questions.map(({ url }) => url)).toEqual(['https://myapp.test/'])
  await questions[0]?.answer(true)
  const app = asked.at(-1)
  expect(app).toMatchObject({ url: 'https://myapp.test/', host: '127.0.0.1' })
  await app?.answer('page')
  expect(server.found()).toBe('https://myapp.test/')
})

test('the next start goes to APP_URL too, though the name is known as Vite prints its own', async () => {
  const server = await starting()
  named(server.server).said.own = true
  listening = [listener(5173)]
  open = [5173, 443]
  await server.print(VITE_ON_NAME)
  await server.look()
  // Laravel's Vite plugin prints it 100 ms after Vite's banner.
  wait(100)
  await server.print(APP_URL)
  await server.look()
  for (let i = 0; i < 3; i++) {
    wait(500)
    await server.look()
  }
  const app = asked.at(-1)
  expect(app).toMatchObject({ url: 'https://myapp.test/', host: '127.0.0.1' })
  await app?.answer('page')
  expect(server.found()).toBe('https://myapp.test/')
})

test('on a no, what the server itself has is shown, and nothing asks again', async () => {
  const server = await starting()
  const { questions } = named(server.server)
  listening = [listener(5173)]
  open = [5173, 443]
  await server.print(VITE)
  await server.print(APP_URL)
  for (let i = 0; i < 8; i++) {
    await noPage()
    wait(500)
    await server.look()
  }
  await questions[0]?.answer(false)
  await server.print(APP_URL)
  await server.look()
  await noPage()
  expect(server.found()).toBe('http://localhost:5173/')
  expect(questions).toHaveLength(1)
  expect(asked.some(({ url }) => url.includes('myapp.test'))).toBe(false)
})

test('a server with a page of its own shows that, and never asks', async () => {
  const server = await starting()
  const { questions } = named(server.server)
  listening = [listener(5173)]
  open = [5173, 443]
  await server.print(VITE)
  await server.print(APP_URL)
  await asked[0]?.answer('page')
  wait(5000)
  await server.look()
  expect(server.found()).toBe('http://localhost:5173/')
  expect(questions).toEqual([])
})

test('without a project’s names, what it prints is only text (a remote tab, a canvas)', async () => {
  const server = await starting()
  open = [443]
  await server.print(APP_URL)
  wait(5000)
  await server.look()
  expect(asked).toEqual([])
  expect(server.found()).toBeNull()
})

for (const [name, banner] of [
  ['a name of its own', '  ➜  Local:   http://myapp.test:4200/'],
  ['a name that begins like this computer’s', '  ➜  Local:   http://localhost.myapp.test:4200/'],
  ['a name behind a user name like it', '  ➜  Local:   http://localhost:4200@myapp.test/'],
] as const) {
  test(`a front end that comes up later at ${name} is neither moved to nor asked about`, async () => {
    for (const status of [200, 404]) {
      const server = await standingIn(status, 'Local: http://localhost:4000/')
      const { questions } = named(server.server)
      await server.up(banner)
      open = [...open, 80]
      listening = [...listening, listener(80)]
      wait(5000)
      await server.look()
      expect(asked).toEqual([])
      expect(questions).toEqual([])
      expect(server.found()).toBe('http://localhost:4000/')
      stop()
      await settled()
    }
  })
}

test('the app at a name the user said yes to stays, whatever else comes up', async () => {
  for (const kind of ['page', 'error-page'] as const) {
    const server = await starting()
    const { said, questions } = named(server.server)
    server.server.untouched = () => 404
    listening = [listener(5173)]
    open = [5173, 443]
    await server.print(VITE)
    await server.print(APP_URL)
    for (let i = 0; i < 8; i++) {
      await noPage()
      wait(500)
      await server.look()
    }
    await questions[0]?.answer(true)
    wait(realAddress.SETTLE_MS + 1)
    await asked.at(-1)?.answer(kind, kind === 'page' ? 200 : 404)
    await until(() => server.found() !== null)
    expect(server.found()).toBe('https://myapp.test/')
    expect(said.own).toBe(true)

    asked = []
    listening = [...listening, listener(4200)]
    open = [...open, 4200]
    await server.print('  ➜  Local:   http://localhost:4200/')
    wait(5000)
    await server.look()
    expect(asked).toEqual([])
    expect(server.found()).toBe('https://myapp.test/')
    stop()
    await settled()
    asked = []
  }
})

/*
 * A Next.js app whose config gives it a path has only a 404 at `/`, and may print a name as well:
 * another program does (`next dev` beside a proxy), or Next.js itself (`next dev -H myapp.test`).
 */
describe('a Next.js app with a path of its own, and a name', () => {
  const NAMED = '   - Local:        http://myapp.test:3000'
  let folder = ''
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'gui-next-'))
    writeFileSync(join(folder, 'next.config.ts'), "export default { basePath: '/docs' }")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  /** It starts, prints `lines` and is asked at `/`; `own`: the user said yes to the name before. */
  async function printing(lines: string[], own = false) {
    const server = await starting(folder)
    const { said, questions } = named(server.server)
    said.own = own
    listening = [listener(3000)]
    open = [3000, 443]
    for (const line of lines) await server.print(line)
    return { ...server, questions }
  }
  const at = (path: string) => asked.filter((ask) => ask.path === path)
  const slash = () => at('/').findLast(({ url }) => url.includes('localhost'))

  test('nobody is asked about the name while the page at the path is still compiled', async () => {
    const server = await printing([NEXT, APP_URL])
    await slash()?.answer('error-page')
    await until(() => at('/docs').length === 1)
    for (let i = 0; i < 3; i++) {
      wait(4000)
      await server.look()
    }
    expect(server.questions).toEqual([])
    expect(server.found()).toBeNull()
    await at('/docs').at(-1)?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/docs')
    expect(server.questions).toEqual([])
  })

  for (const [name, answer] of [
    ['there’s no page at the path either', 'error-page'],
    ['the path has had its time', 'slow'],
  ] as const)
    test(`the question comes at once when ${name}, and a no is enough for the 404`, async () => {
      const server = await printing([NEXT, APP_URL])
      await slash()?.answer('error-page')
      await until(() => at('/docs').length === 1)
      wait(realAddress.SETTLE_MS)
      await server.look()
      expect(server.questions).toEqual([])
      // No clock moves from here on: the name's own time ran meanwhile.
      await at('/docs')[0]?.answer(answer)
      expect(at('/docs')).toHaveLength(1)
      expect(server.questions.map(({ url }) => url)).toEqual(['https://myapp.test/'])
      expect(server.found()).toBeNull()
      await server.questions[0]?.answer(false)
      expect(server.found()).toBe('http://localhost:3000/')
    })

  test('nor before `/` has answered at all, however long that takes to compile', async () => {
    const server = await printing([NEXT, APP_URL])
    wait(3500)
    await server.look()
    expect(server.questions).toEqual([])
    expect(server.found()).toBeNull()
    await slash()?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/')
    expect(server.questions).toEqual([])
  })

  test('nor before a port that opens long after the name was printed', async () => {
    const server = await starting(folder)
    const { questions } = named(server.server)
    await server.print(APP_URL)
    wait(2000)
    listening = [listener(3000)]
    await server.look()
    wait(1000)
    await server.look()
    expect(questions).toEqual([])
    await slash()?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/')
    expect(questions).toEqual([])
  })

  test('a port only for websockets doesn’t hold the question back', async () => {
    const server = await printing([APP_URL])
    await slash()?.answer('socket')
    wait(realAddress.SETTLE_MS)
    await server.look()
    expect(server.questions).toHaveLength(1)
  })

  test('one that prints only a name is found at its path without a question', async () => {
    const server = await printing([NAMED])
    await slash()?.answer('error-page')
    await until(() => at('/docs').length === 1)
    await at('/docs')[0]?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/docs')
    expect(server.questions).toEqual([])
  })

  test('also when `/` takes long to say that it has no page', async () => {
    const server = await printing([NAMED])
    await slash()?.late()
    await until(() => at('/docs').length === 1)
    wait(realAddress.SETTLE_MS)
    await server.look()
    expect(server.found()).toBeNull()
    await at('/docs')[0]?.answer('page')
    expect(server.found()).toBe('http://localhost:3000/docs')
    expect(server.questions).toEqual([])
  })

  test('an app at the name is shown at the path too, after a yes', async () => {
    const server = await printing([NEXT, APP_URL])
    await slash()?.answer('error-page')
    await until(() => at('/docs').length === 1)
    await at('/docs')[0]?.answer('error-page')
    wait(realAddress.SETTLE_MS)
    await server.look()
    asked = []
    await server.questions[0]?.answer(true)
    await until(() => asked.length === 1)
    await asked[0]?.answer('error-page', 404)
    await until(() => at('/docs').length === 1)
    expect(at('/docs')[0]).toMatchObject({ url: 'https://myapp.test/', host: '127.0.0.1' })
    // Its 404 has had its moment, and still waits for the path.
    wait(realAddress.SETTLE_MS + 1)
    await until(() => at('/').length === 2)
    await at('/')[1]?.answer('error-page', 404)
    expect(server.found()).toBeNull()
    await at('/docs')[0]?.answer('page')
    await until(() => at('/').length === 3)
    await at('/')[2]?.answer('error-page', 404)
    expect(server.found()).toBe('https://myapp.test/docs')
    expect(server.gotPage()).toBe(true)
  })

  test('and at once if the yes was given before; a proxy still waiting for it says nothing', async () => {
    const server = await printing([APP_URL], true)
    await until(() => asked.some(({ url }) => url.includes('myapp.test')))
    const app = () => at('/').findLast(({ url }) => url.includes('myapp.test'))
    await app()?.answer('error-page', 502)
    const count = at('/').length
    await until(() => at('/').length > count)
    expect(at('/docs')).toEqual([])
    await app()?.answer('error-page', 404)
    await until(() => at('/docs').length === 1)
    await at('/docs')[0]?.answer('page')
    const later = at('/').length
    await until(() => at('/').length > later)
    await app()?.answer('error-page', 404)
    expect(server.found()).toBe('https://myapp.test/docs')
  })

  for (const [name, kind] of [
    ['is slow to answer', 'slow'],
    ['has only a 404, and said so late', 'error-page'],
  ] as const)
    test(`an app at the name is shown at the path too when \`/\` ${name}`, async () => {
      const server = await printing([APP_URL], true)
      const app = () => at('/').findLast(({ url }) => url.includes('myapp.test'))
      await until(() => !!app())
      wait(4000)
      await app()?.answer(kind)
      await until(() => at('/docs').length === 1)
      expect(server.found()).toBeNull()
      await at('/docs')[0]?.answer('page')
      const count = at('/').length
      await until(() => at('/').length > count)
      await app()?.answer(kind)
      expect(server.found()).toBe('https://myapp.test/docs')
      expect(server.gotPage()).toBe(true)
    })

  test('a name whose page is slow is shown at once when there’s no path in a config', async () => {
    rmSync(join(folder, 'next.config.ts'))
    const server = await printing([APP_URL], true)
    const app = () => at('/').findLast(({ url }) => url.includes('myapp.test'))
    await until(() => !!app())
    wait(4000)
    await app()?.answer('slow')
    await until(() => server.found() !== null)
    expect(server.found()).toBe('https://myapp.test/')
    expect(asked.filter(({ url }) => url.includes('myapp.test'))).toHaveLength(1)
  })

  test('with no page there either, what the name has is shown as before', async () => {
    const server = await printing([APP_URL], true)
    const app = () => at('/').findLast(({ url }) => url.includes('myapp.test'))
    await until(() => !!app())
    await app()?.answer('error-page', 404)
    await until(() => at('/docs').length === 1)
    await at('/docs')[0]?.answer('error-page')
    wait(realAddress.SETTLE_MS + 1)
    const count = at('/').length
    await until(() => at('/').length > count)
    await app()?.answer('error-page', 404)
    expect(server.found()).toBe('https://myapp.test/')
    expect(server.gotPage()).toBe(false)
  })
})

test('a port that says no address and only speaks https is found over https', async () => {
  const server = await starting()
  listening = [listener(3443)]
  await server.look()
  await asked[0]?.answer('other')
  expect(asked.map((a) => a.url)).toEqual(['http://localhost:3443/', 'https://localhost:3443/'])
  await asked[1]?.answer('page')
  expect(asked.at(-1)?.url).toBe('https://localhost:3443/')
  await asked.at(-1)?.answer('page')
  expect(server.found()).toBe('https://localhost:3443/')
  expect(asked).toHaveLength(3)
})

test('one that has no page over https either stays at http, and is asked about https once', async () => {
  const server = await starting()
  listening = [listener(9000)]
  await server.look()
  await asked[0]?.answer('other')
  await asked[1]?.answer('other')
  wait(2000)
  await server.look()
  await asked[2]?.answer('other')
  expect(asked.map((a) => a.url)).toEqual([
    'http://localhost:9000/',
    'https://localhost:9000/',
    'http://localhost:9000/',
  ])
  wait(1000)
  await server.look()
  expect(server.found()).toBe('http://localhost:9000/')
})

test('nor is one asked about https that answers http, or whose address was printed', async () => {
  const server = await starting()
  listening = [listener(3000), listener(4000)]
  await server.print('API at http://localhost:4000/')
  for (const each of [...asked])
    await each.answer(each.url.includes('4000') ? 'other' : 'error-page')
  expect(asked.filter(({ url }) => url.startsWith('https'))).toEqual([])
})
