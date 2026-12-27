import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { resumeUpdates, type UpdateExecutor } from '../src/main/resume-update'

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
    const { url, protocol, hostname, port, path } = this.options
    this.send(new URL(String(url ?? `${protocol}//${hostname}:${port}${path}`)))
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
const { CancellationToken, MacUpdater } = await import('electron-updater')

const MB = 1024 * 1024
const NAME = 'Gui-0.1.0-alpha.2.zip'
const next = randomBytes(4 * MB)
const sha512 = createHash('sha512').update(next).digest('base64')

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const done of cleanup.splice(0)) done()
  squirrel.removeAllListeners()
  squirrel.received = null
})

/** Answers the nth request for the zip. */
type Answer = (nth: number, req: IncomingMessage, res: ServerResponse) => void

/** Sends the part asked for: only `limit` bytes of it, and then `after` it breaks or hangs. */
function send(
  req: IncomingMessage,
  res: ServerResponse,
  { file = next, limit = Number.POSITIVE_INFINITY, after = 'break' as 'break' | 'silence' } = {},
) {
  const from = req.headers.range?.match(/^bytes=(\d+)-$/)?.[1]
  const start = Number(from ?? 0)
  res.writeHead(from ? 206 : 200, {
    'content-length': file.length - start,
    ...(from && { 'content-range': `bytes ${start}-${file.length - 1}/${file.length}` }),
  })
  const body = file.subarray(start, start + limit)
  if (start + body.length === file.length) res.end(body)
  else res.write(body, () => after === 'break' && setTimeout(() => res.destroy(), 20))
}

/** Pipes responses without Node's list, which is where the file is found. */
function hideFile(executor: UpdateExecutor) {
  const { createRequest } = executor
  executor.createRequest = (options, callback) =>
    createRequest.call(executor, options, (response) => {
      response.pipe = (to) => {
        response.on('data', (chunk) => to.write(chunk))
        response.on('end', () => to.end())
        return to
      }
      callback(response)
    })
}

/** One update from the feed by the real electron-updater, on a server that answers with `answer`. */
async function update(answer: Answer, { silence = 60_000, hidden = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gui-update-'))
  /** The range of each request for the zip */
  const asked: (string | undefined)[] = []
  const server = createServer((req, res) => {
    if (req.url?.includes('.yml')) {
      res.end(
        `version: 0.1.0-alpha.2\nfiles:\n  - url: ${NAME}\n    sha512: ${sha512}\n    size: ${next.length}\npath: ${NAME}\nsha512: ${sha512}\n`,
      )
      return
    }
    asked.push(req.headers.range)
    answer(asked.length, req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const config = join(home, 'app-update.yml')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  writeFileSync(
    config,
    `provider: generic\nurl: ${url}\nchannel: alpha\nupdaterCacheDirName: gui-updater\n`,
  )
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
  // electron-updater makes none beside the stand-in app above.
  const { httpExecutor } = new MacUpdater() as unknown as { httpExecutor: UpdateExecutor }
  Object.assign(updater, { httpExecutor })
  if (hidden) hideFile(httpExecutor)
  resumeUpdates(httpExecutor, { silence, waits: [1, 1, 1] })
  const check = async () => {
    Object.assign(squirrel, { received: null })
    const error = await updater.checkForUpdates().then((result) =>
      result?.downloadPromise?.then(
        () => null,
        (reason: Error) => reason,
      ),
    )
    return {
      error,
      /** Squirrel.Mac was given exactly the new version. */
      installed: (await squirrel.received)?.equals(next) ?? false,
      /** What a restart would install from, or anything left of it */
      kept: [NAME, `temp-${NAME}`].some((name) =>
        existsSync(join(home, 'gui-updater/pending', name)),
      ),
    }
  }
  return { ...(await check()), asked, check }
}

const log = console.error
beforeEach(() => {
  console.error = () => undefined
})
afterEach(() => {
  console.error = log
})

test('a good connection is asked for the whole file, once', async () => {
  const { error, installed, asked } = await update((_nth, req, res) => send(req, res))
  expect(error).toBeNull()
  expect(installed).toBe(true)
  expect(asked).toEqual([undefined])
})

test('an update carries on where each break left it', async () => {
  const { error, installed, asked } = await update((_nth, req, res) =>
    send(req, res, { limit: 1.5 * MB }),
  )
  expect(error).toBeNull()
  expect(installed).toBe(true)
  const starts = asked.slice(1).map((range) => Number(range?.match(/^bytes=(\d+)-$/)?.[1]))
  // Never from the start again, and never from before an earlier break.
  expect(starts[0]).toBeGreaterThan(0)
  expect(starts).toEqual([...starts].sort((a, b) => a - b))
})

test('a server that goes silent partway is asked for the rest', async () => {
  const { error, installed, asked } = await update(
    (nth, req, res) => send(req, res, nth < 3 ? { limit: 1.5 * MB, after: 'silence' } : {}),
    { silence: 200 },
  )
  expect(error).toBeNull()
  expect(installed).toBe(true)
  expect(asked.length).toBe(3)
})

test('a server error while asking for the rest is asked again', async () => {
  const { error, installed, asked } = await update((nth, req, res) => {
    if (nth === 2) res.writeHead(503).end()
    else send(req, res, nth === 1 ? { limit: 2 * MB } : {})
  })
  expect(error).toBeNull()
  expect(installed).toBe(true)
  expect(asked.length).toBe(3)
})

test('a server that never answers fails the update', async () => {
  const { error, asked, kept } = await update(() => undefined, { silence: 100 })
  expect(error?.message).toBe('Request timed out')
  expect(asked.length).toBe(1)
  expect(kept).toBe(false)
})

test('a server that needs longer than the limit to answer still updates, one download later', async () => {
  const { error, asked, check } = await update(
    (_nth, req, res) => void setTimeout(() => send(req, res), 600),
    { silence: 200 },
  )
  expect(error?.message).toBe('Request timed out')
  expect(await check()).toMatchObject({ error: null, installed: true })
  expect(asked).toEqual([undefined, undefined])
})

test('without Node’s list, a long download still updates, one download later', async () => {
  const { error, asked, check } = await update(
    (_nth, req, res) => {
      send(req, res, { limit: MB, after: 'silence' })
      setTimeout(() => res.end(next.subarray(MB)), 600)
    },
    { silence: 200, hidden: true },
  )
  expect(error?.message).toBe('Request timed out')
  expect(await check()).toMatchObject({ error: null, installed: true })
  expect(asked).toEqual([undefined, undefined])
})

const damaged = Buffer.from(next)
damaged[next.length - 1] ^= 1
const surprises: [string, number, Answer][] = [
  ['damaged', 2, (_nth, req, res) => send(req, res, { file: damaged })],
  ['of another size', 2, (_nth, req, res) => send(req, res, { file: randomBytes(5 * MB) })],
  [
    'the whole file, by a server that ignores Range',
    2,
    (_nth, req, res) => {
      delete req.headers.range
      send(req, res)
    },
  ],
  [
    'another part than the one asked for',
    2,
    (_nth, _req, res) => {
      res.writeHead(206, { 'content-range': `bytes 0-${next.length - 1}/${next.length}` }).end(next)
    },
  ],
  ['416', 2, (_nth, _req, res) => void res.writeHead(416).end()],
  ['403', 2, (_nth, _req, res) => void res.writeHead(403).end()],
  ['503, each time', 4, (_nth, _req, res) => void res.writeHead(503).end()],
  ['silence', 4, () => undefined],
  ['a few bytes and a break, each time', 4, (_nth, req, res) => send(req, res, { limit: 1000 })],
]
for (const [what, requests, second] of surprises) {
  test(`when the rest is ${what}, it fails as it broke, and the next one starts over`, async () => {
    let failing = true
    const { error, installed, kept, asked, check } = await update(
      (nth, req, res) => {
        if (nth === 1) send(req, res, { limit: 2 * MB })
        else if (failing) second(nth, req, res)
        else send(req, res)
      },
      { silence: 200 },
    )
    // The break itself, not what came after it.
    expect(error?.message).toBe('aborted')
    expect(asked.length).toBe(requests)
    expect(installed || kept).toBe(false)
    failing = false
    expect(await check()).toMatchObject({ error: null, installed: true })
    expect(asked.slice(requests)).toEqual([undefined])
  })
}

test('after it couldn’t carry on, the next download is electron-updater’s alone', async () => {
  const { asked, check } = await update((_nth, req, res) => {
    if (req.headers.range) res.writeHead(403).end()
    else send(req, res, { limit: 2 * MB })
  })
  expect(asked.length).toBe(2)
  await check()
  expect(asked.slice(2)).toEqual([undefined])
  await check()
  expect(asked.slice(3)).toEqual([undefined, expect.any(String)])
})

test('a refused or damaged update isn’t carried on', async () => {
  const refused = await update((_nth, _req, res) => void res.writeHead(500).end())
  expect(refused.error).not.toBeNull()
  expect(refused.asked.length).toBe(1)
  const wrong = await update((_nth, req, res) => send(req, res, { file: damaged }))
  expect(wrong.error?.message).toStartWith('sha512 checksum mismatch')
  expect(wrong.asked.length).toBe(1)
})

test.skipIf(process.platform === 'win32')(
  'a slow disk isn’t taken for a silent server',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'gui-update-'))
    let requests = 0
    const server = createServer((req, res) => {
      requests++
      send(req, res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => {
      server.closeAllConnections()
      server.close()
      rmSync(home, { recursive: true, force: true })
    })
    const { httpExecutor } = new MacUpdater() as unknown as { httpExecutor: UpdateExecutor }
    // Longer than a busy computer may hold this test up: it would pass for a silent server.
    resumeUpdates(httpExecutor, { silence: 500, waits: [1] })
    // A pipe takes nothing until someone reads it.
    const pipe = join(home, 'pipe')
    execFileSync('mkfifo', [pipe])
    const { port } = server.address() as AddressInfo
    const done = httpExecutor.download(new URL(`http://127.0.0.1:${port}/${NAME}`), pipe, {
      sha512,
      cancellationToken: new CancellationToken(),
    } as Parameters<UpdateExecutor['download']>[2])
    await sleep(1200)
    const reader = spawn('cat', [pipe], { stdio: 'ignore' })
    // Listened for from here: it may be gone before the download says it's done.
    const read = once(reader, 'exit')
    await done
    await read
    expect(requests).toBe(1)
  },
)

/** `file` downloaded by electron-updater's own code: `first` is the first answer, up to `drop`. */
function broken(file: Buffer, { waits = [1, 1, 1] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gui-update-'))
  cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  const destination = join(home, NAME)
  const { httpExecutor } = new MacUpdater() as unknown as { httpExecutor: UpdateExecutor }
  /** The range of each request */
  const asked: (string | undefined)[] = []
  const first = Object.assign(new Readable({ read: () => undefined }), {
    statusCode: 200,
    headers: {},
  })
  httpExecutor.createRequest = (options, callback) => {
    const { range } = (options as { headers: Record<string, string> }).headers
    asked.push(range)
    const request = Object.assign(new EventEmitter(), {
      abort: () => undefined,
      end: () => {
        if (!range) return callback(first)
        const start = Number(range.match(/^bytes=(\d+)-$/)?.[1])
        const headers = { 'content-range': `bytes ${start}-${file.length - 1}/${file.length}` }
        callback(Object.assign(Readable.from([file.subarray(start)]), { statusCode: 206, headers }))
      },
    })
    return request as ReturnType<UpdateExecutor['createRequest']>
  }
  resumeUpdates(httpExecutor, { waits })
  const done = httpExecutor
    .download(new URL('http://127.0.0.1/'), destination, {
      sha512: createHash('sha512').update(file).digest('base64'),
      cancellationToken: new CancellationToken(),
    } as Parameters<UpdateExecutor['download']>[2])
    .then(
      () => null,
      (error: NodeJS.ErrnoException) => error,
    )
  const written = async (bytes: number) => {
    while (!existsSync(destination) || statSync(destination).size < bytes) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  const drop = () => first.destroy(new Error('net::ERR_CONNECTION_RESET'))
  return { destination, asked, first, done, written, drop }
}

test('an update carries on when it breaks while a piece is being written', async () => {
  const file = randomBytes(24 * MB)
  const { destination, asked, first, done, written, drop } = broken(file)
  // Big enough that the write isn't over when the connection breaks.
  first.push(file.subarray(0, 16 * MB))
  await written(1)
  drop()
  expect(await done).toBeNull()
  expect(asked.length).toBe(2)
  expect(readFileSync(destination).equals(file)).toBe(true)
})

test('a piece that was only partly written is asked for from where it ends', async () => {
  const { destination, asked, first, done, written, drop } = broken(next, { waits: [200] })
  first.push(next.subarray(0, 2 * MB))
  await written(2 * MB)
  drop()
  await sleep(50)
  truncateSync(destination, 2 * MB - 12_345)
  expect(await done).toBeNull()
  expect(asked).toEqual([undefined, `bytes=${2 * MB - 12_345}-`])
  expect(readFileSync(destination).equals(next)).toBe(true)
})

test('a last piece that was written wrong is never taken for the update', async () => {
  const { destination, asked, first, done, written, drop } = broken(next, { waits: [200] })
  first.push(next.subarray(0, 2 * MB))
  await written(2 * MB)
  drop()
  await sleep(50)
  // The right size, as after a write the disk didn't finish, with nothing in its last bytes
  truncateSync(destination, 2 * MB - 4096)
  truncateSync(destination, 2 * MB)
  expect((await done)?.message).toBe('net::ERR_CONNECTION_RESET')
  expect(asked).toEqual([undefined, `bytes=${2 * MB}-`])
})

test('when the rest can’t be written, the update fails with the disk’s reason', async () => {
  const { destination, asked, first, done, written, drop } = broken(next, { waits: [200, 1, 1] })
  first.push(next.subarray(0, 2 * MB))
  await written(2 * MB)
  drop()
  await sleep(50)
  rmSync(destination)
  mkdirSync(destination)
  // Windows opens the folder and refuses the write.
  expect((await done)?.syscall).toMatch(/^(open|write)$/)
  expect(asked.length).toBe(4)
})

test('an electron-updater without what this changes still updates', () => {
  expect(() => resumeUpdates(undefined)).not.toThrow()
  expect(() => resumeUpdates({} as UpdateExecutor)).not.toThrow()
})
