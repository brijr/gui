import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type AddressCandidate,
  betterNamed,
  findInterval,
  LATE_MS,
  namedPrint,
  onlyWords,
  ownPath,
  type PageKind,
  pickAddress,
  probePage,
  RECENT_OUTPUT_MS,
  SETTLE_MS,
  SLOW_START_MS,
} from '../src/main/app-address'
import {
  listenersOf,
  type ProcReader,
  processGroups,
  procIpv4,
  procIpv6,
  procListeners,
} from '../src/main/ports'

const candidate = (
  port: number,
  kind: PageKind | null,
  printed: number | null = null,
  since = 0,
): AddressCandidate => ({ url: `http://localhost:${port}/`, port, printed, kind, since })

describe('picking the app among what a dev server listens on', () => {
  test('a web page wins at once, even over an API printed before it', () => {
    const api = candidate(4000, 'other', 0)
    const web = candidate(5173, 'page', 1)
    expect(pickAddress([api, web], 10)?.port).toBe(5173)
    // Found by port only, it still beats the printed API.
    expect(pickAddress([api, candidate(3000, 'page')], 10)?.port).toBe(3000)
  })

  test('a page found by port waits while a printed address may still come up', () => {
    // A framework's own worker port answers before the address it printed does.
    const worker = candidate(53123, 'page', null, 0)
    expect(pickAddress([worker], 100, true)).toBeNull()
    expect(pickAddress([worker, candidate(3000, 'page', 0, 50)], 100, true)?.port).toBe(3000)
    expect(pickAddress([worker], SETTLE_MS, true)?.port).toBe(53123)
    // Settled, a web page found by port still beats a printed API.
    expect(pickAddress([worker, candidate(4000, 'other', 0)], SETTLE_MS, true)?.port).toBe(53123)
  })

  test('among web pages, the printed one first, then the lowest port', () => {
    expect(pickAddress([candidate(3001, 'page'), candidate(3000, 'page')], 0)?.port).toBe(3000)
    expect(pickAddress([candidate(3000, 'page'), candidate(4321, 'page', 0)], 0)?.port).toBe(4321)
  })

  test('anything else waits a moment for a web page to show up', () => {
    const api = candidate(4000, 'other', 0, 1000)
    expect(pickAddress([api], 1000 + SETTLE_MS - 1)).toBeNull()
    expect(pickAddress([api], 1000 + SETTLE_MS)?.port).toBe(4000)
  })

  test('once settled, a printed address beats one found by port', () => {
    const now = SETTLE_MS
    // Next.js compiling its first page doesn't answer yet; the API printed first does.
    const api = candidate(4000, 'other', 0)
    const next = candidate(3000, 'slow', 1)
    expect(pickAddress([api, next], now)?.port).toBe(3000)
    expect(pickAddress([candidate(9229, 'other'), candidate(3000, null, 0)], now)?.port).toBe(3000)
    // Unprinted, an error page from an API beats a debugger port.
    expect(pickAddress([candidate(9229, 'other'), candidate(8080, 'error-page')], now)?.port).toBe(
      8080,
    )
  })

  test('a plain-text 404 is worth no more than JSON, a page still starting than an error', () => {
    // A Go API's metrics port must not win over the API, whichever comes first.
    const metrics = candidate(9090, 'not-found')
    expect(pickAddress([metrics, candidate(8080, 'other')], SETTLE_MS)?.port).toBe(8080)
    const nuxt = candidate(3000, 'starting')
    expect(pickAddress([nuxt], SETTLE_MS - 1)).toBeNull()
    expect(pickAddress([nuxt, candidate(2000, 'other')], SETTLE_MS)?.port).toBe(3000)
    expect(pickAddress([nuxt, candidate(5173, 'page')], 0)?.port).toBe(5173)
  })

  test('a port that only takes websockets is never the app', () => {
    // Bun's debugger (BUN_INSPECT) listens at once; Vite's page comes up seconds later.
    const debuggerPort = candidate(9225, 'socket', null, 0)
    expect(pickAddress([debuggerPort], 100_000)).toBeNull()
    expect(pickAddress([debuggerPort], 100_000, true)).toBeNull()
    // Nor does its head start cut short the wait for the others.
    expect(
      pickAddress([debuggerPort, candidate(4000, 'other', 0, 50_000)], 50_000 + SETTLE_MS - 1),
    ).toBeNull()
    expect(
      pickAddress([debuggerPort, candidate(5173, 'slow', 0, 18_000)], 18_000 + SETTLE_MS)?.port,
    ).toBe(5173)
  })

  test('nothing to pick', () => {
    expect(pickAddress([], 100_000)).toBeNull()
  })
})

describe("the path an app lives at, from its dev server's banner", () => {
  const docs = 'http://localhost:4321/docs'
  const own = (url: string, printed: string[], local = printed) =>
    ownPath(url, printed, new Set(local))

  test('the path and query of an address on a Local line', () => {
    expect(own(docs, [docs])).toBe('/docs')
    expect(own(`${docs}/?a=1`, [`${docs}/?a=1`])).toBe('/docs/?a=1')
    // Another port's plain address says nothing about this one.
    expect(own(docs, ['http://localhost:3000/', docs])).toBe('/docs')
  })

  test('none for a plain address, a link in a log, or a port also printed without a path', () => {
    expect(own('http://localhost:4321/', ['http://localhost:4321/'])).toBeNull()
    expect(own('http://localhost:4321/?token=1', ['http://localhost:4321/?token=1'])).toBeNull()
    expect(own(docs, [docs], [])).toBeNull()
    expect(own(docs, [docs, 'http://localhost:4321/'])).toBeNull()
    expect(own(docs, ['http://127.0.0.1:4321/', docs])).toBeNull()
  })
})

describe('how often a starting server is looked for', () => {
  // Each look runs `ps` and `lsof`: how many of them a minute of waiting costs.
  const looksIn = (from: number, ms: number, quiet: (at: number) => number, listening = false) => {
    let looks = 0
    for (let at = from; at < from + ms; at += findInterval(at, quiet(at), listening)) looks++
    return looks
  }
  const silent = (at: number) => at

  test('a normal start is looked at several times a second', () => {
    expect(findInterval(0, 0, false)).toBeLessThanOrEqual(500)
    expect(findInterval(SLOW_START_MS, SLOW_START_MS, false)).toBeLessThanOrEqual(500)
  })

  test('a script that never opens a port and prints nothing is looked at rarely', () => {
    // 40 looks a minute before; a build watcher or a waiting prompt goes on for hours.
    expect(looksIn(SLOW_START_MS + 1, 60_000, silent)).toBeLessThanOrEqual(4)
    expect(findInterval(3_600_000, 3_600_000, false)).toBeGreaterThanOrEqual(15_000)
    expect(findInterval(3_600_000, 3_600_000, false)).toBeLessThanOrEqual(30_000)
  })

  test('a server that printed lately is looked at as often as before', () => {
    // The port usually opens with the output or just after it.
    expect(findInterval(SLOW_START_MS + 1, 0, false)).toBe(1500)
    expect(findInterval(600_000, RECENT_OUTPUT_MS - 1, false)).toBe(1500)
    expect(findInterval(600_000, RECENT_OUTPUT_MS, false)).toBeGreaterThanOrEqual(15_000)
    // The clock can read a moment before the output it's compared with.
    expect(findInterval(600_000, -5, false)).toBe(1500)
  })

  test('with something listening it never slows: an address is picked within moments', () => {
    expect(findInterval(600_000, 600_000, true)).toBe(1500)
    expect(looksIn(SLOW_START_MS + 1, SETTLE_MS * 2, silent, true)).toBeGreaterThanOrEqual(3)
  })
})

describe('asking what a port serves', () => {
  const servers: Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
  })

  async function serve(handler: Parameters<typeof createServer>[1]) {
    const server = createServer(handler)
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return (server.address() as AddressInfo).port
  }

  test('HTML is a page, JSON is not, a redirect is, an HTML error is an error page, a websocket is a socket', async () => {
    const html = await serve((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<h1>hi</h1>')
    })
    const json = await serve((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end('{}')
    })
    const redirect = await serve((_req, res) => {
      res.writeHead(302, { location: '/login' }).end()
    })
    const missing = await serve((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/html' }).end('Cannot GET /')
    })
    const upgrade = await serve((_req, res) => {
      res.writeHead(426, { upgrade: 'websocket' }).end()
    })
    const at = (port: number) => probePage(`http://localhost:${port}/`, '127.0.0.1')
    expect(await at(upgrade)).toBe('socket')
    expect(await at(html)).toBe('page')
    expect(await at(json)).toBe('other')
    expect(await at(redirect)).toBe('page')
    expect(await at(missing)).toBe('error-page')
  })

  test('a 503 page is still starting, and a plain-text 404 is nothing there', async () => {
    const at = async (status: number, type: string) => {
      const port = await serve((_req, res) => {
        res.writeHead(status, { 'content-type': type }).end()
      })
      return probePage(`http://localhost:${port}/`, '127.0.0.1')
    }
    expect(await at(503, 'text/html')).toBe('starting')
    expect(await at(502, 'text/html')).toBe('error-page')
    expect(await at(404, 'text/plain; charset=utf-8')).toBe('not-found')
    // An API that's down, one without a home page, and one with a line of text.
    expect(await at(503, 'application/json')).toBe('other')
    expect(await at(404, 'application/json')).toBe('other')
    expect(await at(200, 'text/plain')).toBe('other')
  })

  test('the Host header names the printed address', async () => {
    let host = ''
    const port = await serve((req, res) => {
      host = req.headers.host ?? ''
      res.end()
    })
    await probePage(`http://localhost:${port}/`, '127.0.0.1')
    expect(host).toBe(`localhost:${port}`)
  })

  test('a slow answer is told of once it is late, and still counts', async () => {
    // Answers only once it's late: never, were nobody told.
    let late = () => {}
    const told = new Promise<void>((resolve) => {
      late = resolve
    })
    const port = await serve((_req, res) => {
      void told.then(() => res.writeHead(200, { 'content-type': 'text/html' }).end())
    })
    expect(await probePage(`http://localhost:${port}/`, '127.0.0.1', '/', late)).toBe('page')
  })

  test('no answer in the time it gets is a slow one', async () => {
    const port = await serve(() => {})
    const url = `http://localhost:${port}/`
    expect(await probePage(url, '127.0.0.1', '/', undefined, 30)).toBe('slow')
  })

  test('an API that greets in words is told from a page, however short', async () => {
    const html = (answer: string | string[], status = 200, type = 'text/html') =>
      serve(async (_req, res) => {
        res.writeHead(status, { 'content-type': type })
        for (const part of [answer].flat().slice(0, -1)) {
          res.write(part)
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        res.end([answer].flat().at(-1))
      })
    const words = async (port: Promise<number>) =>
      onlyWords(`http://localhost:${await port}/`, '127.0.0.1')
    expect(await words(html('API is running...'))).toBe(true)
    expect(await words(html(['API is ', 'running'], 200, 'text/html; charset=utf-8'))).toBe(true)
    expect(await words(html('<h1>Hi</h1>'))).toBe(false)
    expect(await words(html(['Hello ', '<b>you</b>']))).toBe(false)
    expect(await words(html('word '.repeat(41)))).toBe(false)
    expect(await words(html(' \n'))).toBe(false)
    expect(await words(html('Cannot GET', 404))).toBe(false)
    expect(await words(html('API is running', 200, 'text/plain'))).toBe(false)
    const gone = serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': 90 })
      res.write('API is')
      setTimeout(() => res.destroy(), 5)
    })
    expect(await words(gone)).toBe(false)
    expect(await onlyWords('http://localhost:9/', '127.0.0.1')).toBe(false)
  })

  test('one that came in time is not told of', async () => {
    const port = await serve((_req, res) => res.end())
    let late = false
    const started = performance.now()
    await probePage(`http://localhost:${port}/`, '127.0.0.1', '/', () => {
      late = true
    })
    const inTime = performance.now() - started < LATE_MS
    await new Promise((resolve) => setTimeout(resolve, LATE_MS * 2))
    if (inTime) expect(late).toBe(false)
  })

  test('a path is asked for itself, with its query', async () => {
    const seen: string[] = []
    const port = await serve((req, res) => {
      seen.push(req.url ?? '')
      res.writeHead(req.url?.startsWith('/docs') ? 200 : 404, { 'content-type': 'text/html' }).end()
    })
    const url = `http://localhost:${port}/docs?a=1`
    expect(await probePage(url, '127.0.0.1')).toBe('error-page')
    expect(await probePage(url, '127.0.0.1', '/docs?a=1')).toBe('page')
    expect(seen).toEqual(['/', '/docs?a=1'])
  })

  test("a process's own listeners are found by port", async () => {
    const port = await serve((_req, res) => res.end())
    const listeners = await listenersOf(process.pid)
    expect(listeners?.some((l) => l.port === port && l.pid === process.pid)).toBe(true)
    // Windows reads the process table from PowerShell, which takes seconds the first time.
  }, 20_000)
})

describe('listening addresses in /proc/net', () => {
  test('IPv4 addresses read back to front, and any address is *', () => {
    expect(procIpv4('0100007F')).toBe('127.0.0.1')
    expect(procIpv4('00000000')).toBe('*')
  })

  test('IPv6 addresses come out as lsof names them, and IPv4-mapped ones as IPv4', () => {
    expect(procIpv6('00000000000000000000000001000000')).toBe('[::1]')
    expect(procIpv6('00000000000000000000000000000000')).toBe('[::]')
    expect(procIpv6('0000000000000000FFFF00000100007F')).toBe('127.0.0.1')
  })
})

describe('listeners read from /proc', () => {
  const TABLE = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222',
    '   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 111',
    '   2: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 333',
  ].join('\n')
  const denied = () => Promise.reject(new Error('EACCES'))
  const reader: ProcReader = {
    readFile: (path) => (path === '/proc/net/tcp' ? Promise.resolve(TABLE) : denied()),
    readdir: (path) =>
      ({ '/proc/1/fd': Promise.resolve(['3']), '/proc/99/fd': Promise.resolve(['7']) })[path] ??
      denied(),
    readlink: (path) =>
      ({
        '/proc/1/fd/3': Promise.resolve('socket:[222]'),
        '/proc/99/fd/7': Promise.resolve('socket:[333]'),
      })[path] ?? denied(),
  }

  test("a listener whose process can't be read stays, with no owner", async () => {
    const listeners = await procListeners([1, 2, 99], { unowned: true, reader, self: 99 })
    expect(listeners?.filter((l) => l.port === 3000)).toEqual([
      { pid: 1, host: '127.0.0.1', port: 3000 },
      { pid: 0, host: '*', port: 3000 },
    ])
    expect(await processGroups([0])).toEqual(new Map())
  })

  test("a project's own listeners leave out unowned ones", async () => {
    const listeners = await procListeners([1], { unowned: false, reader, self: 99 })
    expect(listeners).toEqual([{ pid: 1, host: '127.0.0.1', port: 3000 }])
  })

  // A dev server Gui starts holds open what Gui listens on itself.
  test('a socket a process has from Gui is not its own', async () => {
    const inherits: ProcReader = {
      ...reader,
      readdir: (path) =>
        path === '/proc/1/fd' ? Promise.resolve(['3', '4']) : reader.readdir(path),
      readlink: (path) =>
        path === '/proc/1/fd/4' ? Promise.resolve('socket:[333]') : reader.readlink(path),
    }
    const listeners = await procListeners([1], { unowned: false, reader: inherits, self: 99 })
    expect(listeners).toEqual([{ pid: 1, host: '127.0.0.1', port: 3000 }])
  })

  test('a port nothing listens on reads no process', async () => {
    const read: string[] = []
    const watched: ProcReader = {
      readFile: reader.readFile,
      readdir: (path) => {
        read.push(path)
        return reader.readdir(path)
      },
      readlink: (path) => {
        read.push(path)
        return reader.readlink(path)
      },
    }
    expect(await procListeners('all', { unowned: true, port: 5173, reader: watched })).toEqual([])
    expect(read).toEqual([])
  })

  test('a port filter keeps only that port, owned or not', async () => {
    const listeners = await procListeners([1, 99], { unowned: true, port: 8080, reader, self: 99 })
    expect(listeners).toEqual([{ pid: 99, host: '127.0.0.1', port: 8080 }])
  })
})

describe('an address with a name of its own in the output', () => {
  test('is the app’s where the tool says so', () => {
    for (const [line, url] of [
      ['  \u279c  APP_URL: https://myapp.test', 'https://myapp.test/'],
      ['  \u279c  Network: https://myapp.test:5173/', 'https://myapp.test:5173/'],
      ['  \u279c  Local:   http://myapp.test:5173/', 'http://myapp.test:5173/'],
      [
        'Your project can be reached at https://my-app.ddev.site https://my-app.ddev.site:8443',
        'https://my-app.ddev.site/',
      ],
      ['Your project can be reached at https://my-app.ddev.site.', 'https://my-app.ddev.site/'],
    ])
      expect(namedPrint(line)?.url).toBe(url)
  })

  test('is not any link a command prints, nor one that’s here or another computer’s already', () => {
    for (const line of [
      'Docs: https://laravel.com/docs',
      'Update available, see https://example.com/changelog',
      '  \u279c  Local:   http://localhost:5173/',
      '  \u279c  Network: http://192.168.1.20:5173/',
      'APP_URL=',
      'MY_APP_URL: https://myapp.test',
      'reached at https://user:secret@myapp.test',
    ])
      expect(namedPrint(line)).toBeNull()
  })

  test('APP_URL is the app, Vite’s Local banner on that name only until it arrives', () => {
    const vite = namedPrint('  \u279c  Local:   https://myapp.test:5173/')
    const app = namedPrint('  \u279c  APP_URL: https://myapp.test')
    expect(vite).toEqual({ url: 'https://myapp.test:5173/', kind: 'dev' })
    expect(app).toEqual({ url: 'https://myapp.test/', kind: 'app' })
    if (!vite || !app) throw new Error('both lines name an address')
    expect(betterNamed(vite, app)).toBe(true)
    expect(betterNamed(app, vite)).toBe(false)
    // The usual port of the same kind (the site) over a hot-reload port.
    expect(
      betterNamed(
        { url: 'https://myapp.test:5173/', kind: 'dev' },
        { url: 'https://myapp.test/', kind: 'dev' },
      ),
    ).toBe(true)
  })
})
