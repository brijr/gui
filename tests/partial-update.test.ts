import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { NodeHttpExecutor } from 'builder-util'
import { retryUpdateParts } from '../src/main/partial-update'
import type { UpdateExecutor } from '../src/main/resume-update'

mock.module('electron', () => ({
  app: new EventEmitter(),
  autoUpdater: new EventEmitter().setMaxListeners(0),
  net: {},
  session: {},
}))
const { MacUpdater } = await import('electron-updater')

const BLOCK = 64 * 1024
const BLOCKS = 24
const NAME = 'Gui-0.1.0-alpha.2.zip'
/** The parts of the new version that the old one doesn't have, as `from-to` */
const PARTS = ['196608-458751', '851968-917503', '1507328-1572863']

const old = randomBytes(BLOCK * BLOCKS)
const next = Buffer.from(old)
for (const part of PARTS) {
  const [from, to] = part.split('-').map(Number)
  randomBytes(to + 1 - from).copy(next, from)
}
const sha512 = (file: Buffer) => createHash('sha512').update(file).digest('base64')

/** The list electron-builder makes beside a zip */
function blockList(file: Buffer) {
  const checksums = Array.from({ length: BLOCKS }, (_, at) =>
    sha512(file.subarray(at * BLOCK, (at + 1) * BLOCK)),
  )
  const sizes = checksums.map(() => BLOCK)
  return gzipSync(
    JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0, checksums, sizes }] }),
  )
}

const cleanup: (() => void)[] = []
const log = console.error
beforeEach(() => {
  console.error = () => undefined
})
afterEach(() => {
  console.error = log
  for (const done of cleanup.splice(0)) done()
})

/** Answers the nth request for a part, or for a list. */
type Answer = (nth: number, req: IncomingMessage, res: ServerResponse) => void

const bounds = (req: IncomingMessage) => {
  const [, from, to] = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/) ?? []
  return [Number(from), Number(to)]
}

/** Sends the part asked for: only `limit` bytes of it, and then `after` it breaks or hangs. */
function send(
  req: IncomingMessage,
  res: ServerResponse,
  { file = next, limit = Number.POSITIVE_INFINITY, after = 'break' as 'break' | 'silence' } = {},
) {
  const [from, to] = bounds(req)
  res.writeHead(206, {
    'content-length': to + 1 - from,
    'content-range': `bytes ${from}-${to}/${file.length}`,
  })
  const body = file.subarray(from, Math.min(to + 1, from + limit))
  if (from + body.length > to) res.end(body)
  else res.write(body, () => after === 'break' && setTimeout(() => res.destroy(), 20))
}

const whole: Answer = (_nth, req, res) => send(req, res)

/** One update from `old` to `next` by the real electron-updater. */
async function update(
  answer: Answer = whole,
  {
    list = (_nth, _req, res) => void res.end(blockList(next)),
    retry = true,
    ...limits
  }: { list?: Answer; retry?: boolean; silence?: number; retries?: number } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'gui-update-'))
  /** The part of each request for one, and `all` for the whole file */
  const asked: string[] = []
  let lists = 0
  const server = createServer((req, res) => {
    // A connection each: Node's keep listeners otherwise.
    res.setHeader('connection', 'close')
    if (req.url?.includes('.yml')) {
      res.end(
        `version: 0.1.0-alpha.2\nfiles:\n  - url: ${NAME}\n    sha512: ${sha512(next)}\n    size: ${next.length}\npath: ${NAME}\nsha512: ${sha512(next)}\n`,
      )
    } else if (req.url?.endsWith('.blockmap')) {
      list(++lists, req, res)
    } else if (req.headers.range) {
      asked.push(req.headers.range.replace('bytes=', ''))
      answer(asked.length, req, res)
    } else {
      asked.push('all')
      res.end(next)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const config = join(home, 'app-update.yml')
  writeFileSync(
    config,
    `provider: generic\nurl: http://127.0.0.1:${(server.address() as AddressInfo).port}\nuseMultipleRangeRequest: false\nchannel: alpha\nupdaterCacheDirName: gui-updater\n`,
  )
  mkdirSync(join(home, 'gui-updater'))
  writeFileSync(join(home, 'gui-updater/update.zip'), old)
  writeFileSync(join(home, 'gui-updater/current.blockmap'), blockList(old))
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
  const httpExecutor = Object.assign(new NodeHttpExecutor(), {
    // As Electron's, which isn't there in a test.
    download: async (url: URL, destination: string) => {
      writeFileSync(destination, Buffer.from(await (await fetch(url)).arrayBuffer()))
      return destination
    },
  })
  // Squirrel.Mac isn't there to fetch it.
  Object.assign(updater, { httpExecutor, nativeUpdater: { setFeedURL: () => undefined } })
  updater.autoInstallOnAppQuit = false
  updater.logger = null
  updater.on('error', () => undefined)
  if (retry) {
    retryUpdateParts(httpExecutor as unknown as UpdateExecutor, { waits: [1, 1, 1], ...limits })
  }
  await (await updater.checkForUpdates())?.downloadPromise
  const file = join(home, 'gui-updater/pending', NAME)
  ;(updater as unknown as { closeServerIfExists(): void }).closeServerIfExists()
  return { asked, lists, updated: readFileSync(file).equals(next) }
}

test('on a good connection each part is asked for once, as without this', async () => {
  const alone = await update(whole, { retry: false })
  expect(alone).toEqual({ asked: PARTS, lists: 1, updated: true })
  expect(await update()).toEqual(alone)
})

test('of a part that broke, only what is missing is asked for again', async () => {
  const { asked, updated } = await update((nth, req, res) =>
    send(req, res, nth === 1 ? { limit: 100_000 } : {}),
  )
  expect(updated).toBe(true)
  expect(asked).toEqual([PARTS[0], `${196608 + 100_000}-458751`, PARTS[1], PARTS[2]])
})

const hiccups: [string, Answer][] = [
  ['breaks before it answers', (_nth, req) => void req.socket.destroy()],
  ['goes silent before it answers', () => undefined],
  ['goes silent partway', (_nth, req, res) => send(req, res, { limit: 1000, after: 'silence' })],
  ['answers with an error of its own', (_nth, _req, res) => void res.writeHead(503).end()],
]
for (const [what, hiccup] of hiccups) {
  test(`a server that ${what} is asked again`, async () => {
    const { asked, updated } = await update(
      (nth, req, res) => (nth === 2 ? hiccup(nth, req, res) : send(req, res)),
      { silence: 150 },
    )
    expect(updated).toBe(true)
    expect(asked.length).toBe(4)
    expect(asked).not.toContain('all')
  })
}

const damaged = Buffer.from(next)
damaged[200_000] ^= 1
const surprises: [string, number, Answer][] = [
  ['breaks', 4, (_nth, req) => void req.socket.destroy()],
  ['goes silent', 4, () => undefined],
  ['answers 503', 4, (_nth, _req, res) => void res.writeHead(503).end()],
  ['answers 403', 1, (_nth, _req, res) => void res.writeHead(403).end()],
  ['answers 416', 1, (_nth, _req, res) => void res.writeHead(416).end()],
  ['ignores Range', 1, (_nth, _req, res) => void res.writeHead(200).end(next)],
  [
    'sends another part',
    1,
    (_nth, _req, res) => {
      res.writeHead(206, { 'content-range': `bytes 0-262143/${next.length}` })
      res.end(next.subarray(0, 262144))
    },
  ],
  [
    'sends more than the part',
    1,
    (_nth, _req, res) => void res.writeHead(206).end(next.subarray(196608)),
  ],
  ['sends damaged parts', 3, (_nth, req, res) => send(req, res, { file: damaged })],
]
for (const [what, requests, answer] of surprises) {
  test(`when the server always ${what}, the whole file is downloaded`, async () => {
    const { asked, updated } = await update(answer, { silence: 150 })
    expect(updated).toBe(true)
    expect(asked.length).toBe(requests + 1)
    expect(asked.at(-1)).toBe('all')
  })
}

test('an update asks again only so many times, all its parts together', async () => {
  const seen = new Set<string>()
  const once: Answer = (_nth, req, res) => {
    const part = String(req.headers.range)
    if (seen.has(part)) send(req, res)
    else req.socket.destroy()
    seen.add(part)
  }
  const enough = await update(once, { retries: 3 })
  expect(enough.updated).toBe(true)
  expect(enough.asked).not.toContain('all')
  seen.clear()
  const { asked, updated } = await update(once, { retries: 2 })
  expect(updated).toBe(true)
  expect(asked).toEqual([PARTS[0], PARTS[0], PARTS[1], PARTS[1], PARTS[2], 'all'])
})

test('a part without a Content-Range is taken, as electron-updater does', async () => {
  const { asked, updated } = await update((_nth, req, res) => {
    const [from, to] = bounds(req)
    res.writeHead(206).end(next.subarray(from, to + 1))
  })
  expect(updated).toBe(true)
  expect(asked).toEqual(PARTS)
})

for (const [what, hiccup] of [
  ['breaks', (_nth, req) => void req.socket.destroy()],
  ['goes silent', () => undefined],
] as [string, Answer][]) {
  test(`a list of blocks whose server ${what} is asked for again`, async () => {
    const list: Answer = (nth, req, res) =>
      nth === 1 ? hiccup(nth, req, res) : void res.end(blockList(next))
    expect(await update(whole, { list, silence: 150 })).toEqual({
      asked: PARTS,
      lists: 2,
      updated: true,
    })
  })
}

test('a list that isn’t there is asked for once, and the whole file downloaded', async () => {
  const list: Answer = (_nth, _req, res) => void res.writeHead(404).end()
  expect(await update(whole, { list })).toEqual({ asked: ['all'], lists: 1, updated: true })
})

/** An executor whose requests the test answers. */
function byHand(limits: { silence?: number; waits?: number[] } = {}) {
  type Asked = EventEmitter & {
    options: { headers: { range: string } }
    answer(response: Readable): void
    aborted: boolean
    followed: number
  }
  const asked: Asked[] = []
  const executor = {
    download: async () => '',
    createRequest(options: Asked['options'], callback: (response: Readable) => void) {
      const request = Object.assign(new EventEmitter(), {
        options,
        aborted: false,
        followed: 0,
        answer: (response: Readable) =>
          callback(Object.assign(response, { statusCode: 206, headers: {} })),
        end: () => undefined,
        abort: () => void Object.assign(request, { aborted: true }),
        followRedirect: () => void request.followed++,
      })
      asked.push(request)
      return request
    },
  }
  retryUpdateParts(executor as unknown as UpdateExecutor, { waits: [1, 1, 1], ...limits })
  const ask = (range: string, callback: (response: Readable) => void) =>
    executor.createRequest({ headers: { range } }, callback) as unknown as EventEmitter & {
      end(): void
      abort(): void
      followRedirect(): void
    }
  return { asked, ask }
}

test('a slow disk isn’t taken for a silent server', async () => {
  const { asked, ask } = byHand({ silence: 30 })
  let part = new Readable()
  ask(`bytes=0-${next.length - 1}`, (response) => {
    part = response
  }).end()
  const response = new PassThrough({ highWaterMark: next.length })
  asked[0].answer(response)
  response.end(next)
  await sleep(200)
  expect(asked.length).toBe(1)
  expect(Buffer.concat(await part.toArray()).equals(next)).toBe(true)
  expect(asked[0].aborted).toBe(false)
})

test('a broken HTTP/3 or HTTP/2 connection is a break like any other', async () => {
  for (const name of ['ERR_QUIC_PROTOCOL_ERROR', 'ERR_HTTP2_PING_FAILED']) {
    const { asked, ask } = byHand()
    let part = new Readable()
    ask('bytes=10-19', (response) => {
      part = response
    }).end()
    // As Electron does it: the same error on the answer and on the request.
    const response = new PassThrough()
    asked[0].answer(response)
    response.write('0123')
    await sleep(5)
    response.destroy(new Error(`net::${name}`))
    asked[0].emit('error', new Error(`net::${name}`))
    while (asked.length < 2) await sleep(1)
    expect(asked[1].options.headers.range).toBe('bytes=14-19')
    asked[1].answer(Readable.from([Buffer.from('456789')]))
    expect(Buffer.concat(await part.toArray()).toString()).toBe('0123456789')
    expect(asked.length).toBe(2)
  }
})

test('a request that’s ended isn’t asked again', async () => {
  const { asked, ask } = byHand()
  const request = ask('bytes=10-19', () => undefined)
  request.on('error', () => undefined)
  request.end()
  asked[0].emit('error', new Error('net::ERR_NETWORK_CHANGED'))
  request.abort()
  await sleep(20)
  expect(asked.length).toBe(1)
})

test('electron-updater decides about a redirect', () => {
  const { asked, ask } = byHand()
  const request = ask('bytes=10-19', () => undefined)
  const redirects: unknown[] = []
  request.on('redirect', (...args) => {
    redirects.push(args)
    request.followRedirect()
  })
  request.end()
  asked[0].emit('redirect', 302, 'GET', 'https://example.com/')
  expect(redirects).toEqual([[302, 'GET', 'https://example.com/']])
  expect(asked[0].followed).toBe(1)
  // Left alone, it would fail minutes later, in the middle of another test.
  request.abort()
})

test('an electron-updater without what this changes still updates', () => {
  expect(() => retryUpdateParts(undefined)).not.toThrow()
  expect(() => retryUpdateParts({} as UpdateExecutor)).not.toThrow()
})
