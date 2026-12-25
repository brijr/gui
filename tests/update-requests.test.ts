import { afterEach, describe, expect, mock, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { steadyUpdateRequests } from '../src/main/update-requests'

/** Electron's response: a stream fed by its network code, which waits while nobody reads. */
class Response extends Readable {
  statusCode: number
  statusMessage: string
  headers: IncomingMessage['headers']
  constructor(private incoming: IncomingMessage) {
    super()
    this.statusCode = incoming.statusCode ?? 0
    this.statusMessage = incoming.statusMessage ?? ''
    this.headers = incoming.headers
    incoming.on('data', (chunk) => {
      if (!this.push(chunk)) incoming.pause()
    })
    incoming.on('end', () => this.push(null))
  }
  override _read() {
    this.incoming.resume()
  }
}

/**
 * Electron's `net.request` over Node's http, with the events Electron's has: no 'socket', a
 * 'close' as soon as it's sent, and a break partway is an error on both request and response.
 */
class Request extends EventEmitter {
  private aborted = false
  private following = false
  private sent: ReturnType<typeof request> | null = null
  private response: Response | null = null
  constructor(private options: Record<string, unknown> & { headers?: Record<string, string> }) {
    super()
  }
  abort() {
    if (this.aborted) return
    this.aborted = true
    process.nextTick(() => this.emit('abort'))
    this.sent?.destroy()
    this.response?.destroy()
  }
  followRedirect() {
    this.following = true
  }
  end() {
    const { protocol, hostname, port, path } = this.options
    this.send(new URL(`${protocol}//${hostname}:${port}${path}`))
    process.nextTick(() => this.emit('close'))
  }
  private fail(error: Error) {
    if (this.aborted) return
    this.aborted = true
    this.response?.destroy(error)
    this.emit('error', error)
  }
  private send(url: URL) {
    const sent = request(url, { headers: this.options.headers, agent: false }, (incoming) => {
      const { location } = incoming.headers
      incoming.on('error', (error) => this.fail(error))
      if (!location) {
        this.response = new Response(incoming)
        this.emit('response', this.response)
        return
      }
      incoming.resume()
      this.following = false
      this.emit('redirect', incoming.statusCode, 'GET', location, incoming.headers)
      if (this.following) this.send(new URL(location))
    })
    this.sent = sent
    sent.on('error', (error) => this.fail(error))
    sent.end()
  }
}

/** Squirrel.Mac: fetches what electron-updater hands it. */
class Squirrel extends EventEmitter {
  received: Promise<Buffer> | null = null
  private feed = { url: '', headers: {} as Record<string, string> }
  setFeedURL(feed: Squirrel['feed']) {
    this.feed = feed
  }
  checkForUpdates() {
    this.received = this.fetch()
  }
  private async fetch() {
    const { url } = await (await fetch(this.feed.url, { headers: this.feed.headers })).json()
    return Buffer.from(await (await fetch(url)).arrayBuffer())
  }
}

const squirrel = new Squirrel()
mock.module('electron', () => ({
  app: Object.assign(new EventEmitter(), {
    getVersion: () => '0.1.0-alpha.1',
    getName: () => 'gui',
    isPackaged: true,
  }),
  autoUpdater: squirrel,
  net: { request: (options: ConstructorParameters<typeof Request>[0]) => new Request(options) },
  session: { fromPartition: () => ({}) },
}))
const { MacUpdater } = await import('electron-updater')

type Executor = NonNullable<Parameters<typeof steadyUpdateRequests>[0]>
/** What sends an updater's requests, where Gui finds it (updates.ts) */
const executorOf = (updater: object) => (updater as { httpExecutor: Executor }).httpExecutor
/** A new one, made by electron-updater itself: it makes none beside the stand-in app below. */
const makeExecutor = () => executorOf(new MacUpdater())

const MB = 1024 * 1024
const BLOCK = 64 * 1024
const NAME = 'Gui-0.1.0-alpha.2.zip'
const next = randomBytes(4 * MB)
/** The version before: five blocks of the new one are different. */
const previous = Buffer.from(next)
for (const block of [3, 14, 25, 36, 47]) randomBytes(BLOCK).copy(previous, block * BLOCK)

const sha512 = (data: Buffer) => createHash('sha512').update(data).digest('base64')
function blockmap(data: Buffer) {
  const sizes: number[] = []
  const checksums: string[] = []
  for (let at = 0; at < data.length; at += BLOCK) {
    const block = data.subarray(at, at + BLOCK)
    sizes.push(block.length)
    checksums.push(createHash('sha256').update(block).digest('base64'))
  }
  return gzipSync(
    JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0, checksums, sizes }] }),
  )
}

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const done of cleanup.splice(0)) done()
  squirrel.removeAllListeners()
  squirrel.received = null
})

interface Asked {
  path: string
  range: string | undefined
  /** Bytes of the file sent */
  sent: number
}
/** Answers a request for the zip itself, or returns false to have it answered as usual. */
type Answer = (nth: number, req: IncomingMessage, res: ServerResponse, asked: Asked) => boolean

/** Sends the part asked for: only `limit` bytes of it, and then `after` it breaks or hangs. */
function send(
  req: IncomingMessage,
  res: ServerResponse,
  asked: Asked,
  {
    file = next,
    etag = '"one"',
    limit = Number.POSITIVE_INFINITY,
    after = 'break' as 'break' | 'silence',
  } = {},
) {
  const [, from, to] = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/) ?? []
  const start = Number(from ?? 0)
  const end = Number(to ?? file.length - 1)
  res.writeHead(from ? 206 : 200, {
    etag,
    'accept-ranges': 'bytes',
    'content-length': end - start + 1,
    ...(from && { 'content-range': `bytes ${start}-${end}/${file.length}` }),
  })
  const body = file.subarray(start, Math.min(end + 1, start + limit))
  asked.sent += body.length
  if (body.length === end - start + 1) res.end(body)
  else res.write(body, () => after === 'break' && setTimeout(() => res.destroy(), 20))
  return true
}

/** One update from the feed by the real electron-updater, on a server that answers with `answer`. */
async function update(
  answer: Answer = () => false,
  { small = false, steady = true, feed = (_res: ServerResponse): boolean => false } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'gui-update-'))
  const asked: Asked[] = []
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '', 'http://x').pathname
    if (path.endsWith('.yml')) {
      if (feed(res)) return
      res.end(
        `version: 0.1.0-alpha.2\nfiles:\n  - url: ${NAME}\n    sha512: ${sha512(next)}\n    size: ${next.length}\npath: ${NAME}\nsha512: ${sha512(next)}\n`,
      )
      return
    }
    if (path.endsWith('.blockmap')) {
      res.end(blockmap(path.includes('alpha.1') ? previous : next))
      return
    }
    const one: Asked = { path, range: req.headers.range, sent: 0 }
    asked.push(one)
    if (!answer(asked.length, req, res, one)) send(req, res, one)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const config = join(home, 'app-update.yml')
  writeFileSync(
    config,
    `provider: generic\nurl: ${url}\nchannel: alpha\nuseMultipleRangeRequest: false\nupdaterCacheDirName: gui-updater\n`,
  )
  const cache = join(home, 'gui-updater')
  mkdirSync(cache)
  if (small) writeFileSync(join(cache, 'update.zip'), previous)

  const updater = new MacUpdater(undefined, {
    version: '0.1.0-alpha.1',
    name: 'gui',
    isPackaged: true,
    appUpdateConfigPath: config,
    userDataPath: home,
    baseCachePath: home,
    whenReady: async () => undefined,
    relaunch: () => undefined,
    quit: () => undefined,
    onQuit: () => undefined,
  } as never)
  updater.logger = null
  updater.on('error', () => undefined)
  const executor = makeExecutor()
  Object.assign(updater, { httpExecutor: executor })
  if (steady) steadyUpdateRequests(executor, { silence: 300, waits: [1, 1, 1] })
  const run = async () => {
    const result = await updater.checkForUpdates()
    await result?.downloadPromise
  }
  const error = await run().then(
    () => null,
    (reason: Error) => reason,
  )
  return {
    error,
    asked,
    sent: asked.reduce((sum, { sent }) => sum + sent, 0),
    /** Squirrel.Mac was given exactly the new version. */
    installed: (await squirrel.received)?.equals(next) ?? false,
    /** The file a restart would install from */
    kept: existsSync(join(cache, 'pending', NAME)),
    leftovers: () => existsSync(join(cache, 'pending', `temp-${NAME}`)),
    again: run,
    cached: () => readFileSync(join(cache, 'update.zip')),
  }
}

describe('the whole file', () => {
  test('is asked for once on a good connection, as electron-updater asks for it', async () => {
    const without = await update(undefined, { steady: false })
    expect(without).toMatchObject({ error: null, installed: true, sent: next.length })
    squirrel.received = null
    const { asked, ...result } = await update()
    expect(result).toMatchObject({ error: null, installed: true, sent: next.length })
    expect(asked).toEqual(without.asked)
  })

  test('carries on where each break left it', async () => {
    // Every connection breaks after 1.5 MB.
    const { error, installed, asked, sent } = await update((_nth, req, res, one) =>
      send(req, res, one, { limit: 1.5 * MB }),
    )
    expect(error).toBeNull()
    expect(installed).toBe(true)
    expect(asked[0].range).toBeUndefined()
    for (const { range } of asked.slice(1)) expect(range).toMatch(/^bytes=\d+-4194303$/)
    // What was in a broken connection's buffers comes again.
    expect(sent).toBeLessThan(next.length + (asked.length - 1) * 0.5 * MB)
  })

  test('ends a silent connection and asks for the rest', async () => {
    const { error, installed, asked } = await update((nth, req, res, one) =>
      send(req, res, one, nth === 1 ? { limit: 2 * MB, after: 'silence' } : {}),
    )
    expect(error).toBeNull()
    expect(installed).toBe(true)
    expect(asked.length).toBe(2)
  })

  test('fails when the server stays silent, and nothing is kept', async () => {
    const silent = await update(() => true)
    expect(silent.error?.message).toBe('Request timed out')
    expect(silent.asked.length).toBe(4)
    expect(silent.kept || silent.installed).toBe(false)
  })

  test('always ends: a server that breaks after a few bytes each time is given up on', async () => {
    const { error, asked, kept } = await update((_nth, req, res, one) =>
      send(req, res, one, { limit: 1000 }),
    )
    expect(error).not.toBeNull()
    expect(asked.length).toBe(4)
    expect(kept).toBe(false)
  })

  const refusals: [string, Answer][] = [
    [
      'another version of the file',
      (_nth, req, res, one) =>
        send(req, res, one, { file: randomBytes(next.length), etag: '"two"' }),
    ],
    [
      'a file of another size',
      (_nth, req, res, one) => send(req, res, one, { file: randomBytes(next.length + 1) }),
    ],
    [
      'the whole file, by a server that ignores Range',
      (_nth, req, res, one) => {
        delete req.headers.range
        return send(req, res, one)
      },
    ],
    [
      '416',
      (_nth, _req, res) => {
        res.writeHead(416).end()
        return true
      },
    ],
    [
      '403, an address that has expired',
      (_nth, _req, res) => {
        res.writeHead(403).end()
        return true
      },
    ],
  ]
  for (const [what, second] of refusals) {
    test(`fails, and starts over at the next check, when the rest is ${what}`, async () => {
      const result = await update((nth, req, res, one) => {
        if (nth === 1) return send(req, res, one, { limit: 2 * MB })
        return nth === 2 && second(nth, req, res, one)
      })
      expect(result.error).not.toBeNull()
      expect(result.asked.length).toBe(2)
      expect(result).toMatchObject({ installed: false, kept: false })
      expect(result.leftovers()).toBe(false)
      await result.again()
      expect(result.asked.length).toBe(3)
      expect(result.asked[2].range).toBeUndefined()
      expect((await squirrel.received)?.equals(next)).toBe(true)
    })
  }

  test('isn’t carried on without an ETag', async () => {
    const { error, asked } = await update((_nth, req, res, one) =>
      send(req, res, one, { limit: 2 * MB, etag: '' }),
    )
    expect(error).not.toBeNull()
    expect(asked.length).toBe(1)
  })

  test('is refused by electron-updater’s checksum when the rest is damaged', async () => {
    const damaged = Buffer.from(next)
    damaged[next.length - 1] ^= 1
    const { error, installed, kept } = await update((nth, req, res, one) =>
      send(req, res, one, nth === 1 ? { limit: 2 * MB } : { file: damaged }),
    )
    expect(error?.message).toStartWith('sha512 checksum mismatch')
    expect(installed || kept).toBe(false)
  })

  test('follows a redirect, for the file and for the rest of it', async () => {
    let base = ''
    const { error, installed, asked } = await update((_nth, req, res, one) => {
      base ||= `http://${req.headers.host}`
      if (one.path !== '/signed') {
        res.writeHead(302, { location: `${base}/signed` }).end()
        return true
      }
      return send(req, res, one, one.range ? {} : { limit: 2 * MB })
    })
    expect(error).toBeNull()
    expect(installed).toBe(true)
    expect(asked.map(({ path }) => path)).toEqual([`/${NAME}`, '/signed', '/signed'])
  })
})

describe('a small update', () => {
  const changed = 5 * BLOCK

  test('takes only the parts that changed', async () => {
    const { error, installed, sent, asked } = await update(undefined, { small: true })
    expect(error).toBeNull()
    expect(installed).toBe(true)
    expect(asked.length).toBe(5)
    expect(sent).toBe(changed)
  })

  test('stays small when a part breaks, hangs or can’t be reached', async () => {
    const { error, installed, sent, asked, cached } = await update(
      (nth, req, res, one) => {
        if (nth === 2) return send(req, res, one, { limit: 30_000 })
        if (nth === 4) return send(req, res, one, { limit: 30_000, after: 'silence' })
        if (nth === 6) {
          res.destroy()
          return true
        }
        return false
      },
      { small: true },
    )
    expect(error).toBeNull()
    expect(installed).toBe(true)
    expect(asked.length).toBe(8)
    expect(sent).toBeLessThanOrEqual(changed + 60_000)
    expect(cached().equals(next)).toBe(true)
  })

  test('becomes the whole file, once, when the server ignores Range', async () => {
    const { error, installed, asked } = await update(
      (_nth, req, res, one) => {
        delete req.headers.range
        return send(req, res, one)
      },
      { small: true },
    )
    expect(error).toBeNull()
    expect(installed).toBe(true)
    expect(asked.length).toBe(2)
  })
})

test('a feed that never answers, or stops halfway, fails the check', async () => {
  for (const feed of [
    () => true,
    (res: ServerResponse) => {
      res.write('version: 0.1.0')
      return true
    },
  ]) {
    const { error, asked } = await update(undefined, { feed })
    expect(error?.message).toContain('Request timed out')
    expect(asked.length).toBe(0)
  }
})

test('a disk that can’t keep up, or is full, isn’t taken for a silent server', async () => {
  const executor = makeExecutor()
  steadyUpdateRequests(executor, { silence: 50, waits: [1] })
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    send(req, res, { path: '', range: undefined, sent: 0 })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const chunks: Buffer[] = []
  await new Promise<void>((resolve, reject) => {
    const options = { protocol: 'http:', hostname: '127.0.0.1', port, path: '/file.zip' }
    const asked = executor.createRequest(options, (response) => {
      response.once('data', () => {
        response.pause()
        setTimeout(() => response.resume(), 200)
      })
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', resolve)
    })
    asked.on('error', reject)
    asked.end()
  })
  expect(Buffer.concat(chunks).equals(next)).toBe(true)
  expect(requests).toBe(1)
})

test('an electron-updater without the requests this wraps still updates', () => {
  expect(() => steadyUpdateRequests(undefined)).not.toThrow()
})
