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
  host: string
  answer(kind: Kind): Promise<void>
}

const realAddress = { ...appAddress }
const realPorts = { ...ports }
let driven = false
let listening: ports.PortListener[] = []
let asked: Asked[] = []

mock.module('../src/main/app-address', () => ({
  ...realAddress,
  probePage: (url: string, host: string) => {
    if (!driven) return realAddress.probePage(url, host)
    return new Promise<Kind>((resolve) => {
      asked.push({
        url,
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
  listenersOn: async (port: number) => (driven ? null : realPorts.listenersOn(port)),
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
  }
}

const listener = (port: number, host = '127.0.0.1') => ({ pid: 1, host, port })
const wait = (ms: number) => setSystemTime(new Date(Date.now() + ms))

beforeEach(() => {
  driven = true
  listening = []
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
