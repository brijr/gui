import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test'
import * as appAddress from '../src/main/app-address'
import * as ports from '../src/main/ports'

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
  answer(kind: Kind): Promise<void>
}

const realAddress = { ...appAddress }
const realPorts = { ...ports }
let driven = false
let listening: ports.PortListener[] = []
/** All that listens on any port, others' included; null when the system won't say */
let everyone: ports.PortListener[] | null = null
let asked: Asked[] = []

mock.module('../src/main/app-address', () => ({
  ...realAddress,
  probePage: (url: string, host: string, path = '/') => {
    if (!driven) return realAddress.probePage(url, host, path)
    return new Promise<Kind>((resolve) => {
      asked.push({
        url,
        path,
        host,
        answer: async (kind) => {
          resolve(kind)
          await settled()
        },
      })
    })
  },
}))
mock.module('../src/main/ports', () => ({
  ...realPorts,
  listenersOf: async (pid: number) => (driven ? [...listening] : realPorts.listenersOf(pid)),
  listenersOn: async (port: number) =>
    driven ? (everyone?.filter((l) => l.port === port) ?? null) : realPorts.listenersOn(port),
  processGroups: async (pids: number[]) =>
    driven ? new Map(pids.map((pid) => [pid, pid])) : realPorts.processGroups(pids),
}))

const { DevServer } = await import('../src/main/dev-server')

/** Lets everything already due run; the next look by the clock is 400 ms away. */
const settled = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)))

const START = Date.UTC(2026, 0, 1)
let stop = () => {}

/** A server that's starting; `look` looks at its ports now, `print` is a line of its output. */
async function starting() {
  const server = new DevServer('/project')
  const inner = server as unknown as {
    proc: { pid: number } | null
    run: number
    wakeFind(): void
    onData(chunk: string): void
    findApp(run: number): Promise<void>
  }
  inner.proc = { pid: 1 }
  server.state = { ...server.state, status: 'starting' }
  void inner.findApp(inner.run)
  stop = () => {
    inner.proc = null
    inner.run++
    inner.wakeFind()
    void server.dispose()
  }
  await settled()
  return {
    found: () => (server.state.status === 'running' ? server.state.url : null),
    look: async () => {
      inner.wakeFind()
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
  }
}

const listener = (port: number, host = '127.0.0.1') => ({ pid: 1, host, port })
const wait = (ms: number) => setSystemTime(new Date(Date.now() + ms))

beforeEach(() => {
  driven = true
  listening = []
  everyone = null
  asked = []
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
